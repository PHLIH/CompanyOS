/**
 * The turn signals of a Kortix channel session (Channels v2), called from the
 * turn relay (channels/turn-relay.ts) and the turn-stream route:
 *
 *   turn began / read a steered message → its queued runs work (runs-lifecycle.ts)
 *   turn ended                          → its working runs settle, 👀 comes off
 *
 * A turn that ends without a post (`kortix messages send`) gets its final
 * assistant text posted in its thread: the Slack rule (learnings 2026-11-28,
 * "a turn the platform starts in a Slack session must answer its thread").
 * That includes a turn no channel message started (a subagent's report, a
 * peer message, a connector sign-in, an auto-recovery): its reply goes to the
 * session's thread too. A turn that posted does not post twice; a stopped turn
 * posts nothing; a retryable error has not ended the turn.
 */
import { channelMessages, projectSessions, sessionTurns } from '@kortix/db';
import { and, desc, eq, gte } from 'drizzle-orm';
import { logger } from '../../lib/logger';
import { db } from '../../shared/db';
import { claimThreadCreate } from '../core/threads';
import { classifyTurnError } from '../slack/errors';
import type { TurnErrorInfo } from '../slack/errors';
import { loadAgentBinding, postAsAgent } from './agent-service';
import { kortixChannelMeta, syncSessionGrants } from './port';
import { activeSessionRunRows, sessionTurnBegan, settleSessionRuns } from './runs-lifecycle';

/** Prompt sources of a turn the platform started for the session's thread (as Slack's). */
export const THREAD_FOLLOW_UP_SOURCES: ReadonlySet<string> = new Set([
  'system:subagent-finished',
  'system:peer-message',
  'system:connector-connected',
  'system:auto-recovery',
]);

/** A turn end the session settles on: an idle, or an error the runtime does not retry (sandbox-deadline-policy.ts). */
export function isTerminalEnd(status: 'idle' | 'error', errorInfo?: { isRetryable?: boolean } | null): boolean {
  return status !== 'error' || errorInfo?.isRetryable !== true;
}

/** The run error people read: the classified title, then the runtime's words. */
export function runErrorText(errorInfo?: TurnErrorInfo): string {
  const classified = classifyTurnError(errorInfo);
  const message = errorInfo?.message?.trim();
  return message && !classified.title.includes(message) ? `${classified.title}: ${message}` : classified.title;
}

/** A turn of a Kortix channel session began (`turn_accepted`, `turn_begin`) or read a steer (`steer_read`). */
export async function kortixTurnBegan(sessionId: string, metadata: unknown): Promise<void> {
  const meta = kortixChannelMeta(metadata);
  if (meta) await syncSessionGrants(sessionId, meta);
  await sessionTurnBegan(sessionId);
}

/** Whether the session posted in a channel at or after `since`. */
async function postedSince(sessionId: string, since: string): Promise<boolean> {
  const [row] = await db
    .select({ id: channelMessages.messageId })
    .from(channelMessages)
    .where(and(eq(channelMessages.sessionId, sessionId), eq(channelMessages.authorKind, 'agent'), gte(channelMessages.createdAt, since)))
    .limit(1);
  return !!row;
}

async function turnStartedAt(sessionId: string, messageId: string): Promise<string | null> {
  const [row] = await db
    .select({ startedAt: sessionTurns.startedAt })
    .from(sessionTurns)
    .where(and(eq(sessionTurns.sessionId, sessionId), eq(sessionTurns.messageId, messageId)))
    .orderBy(desc(sessionTurns.startedAt))
    .limit(1);
  const value = row?.startedAt as unknown;
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

/** Post the turn's final text as the agent, once per `claimKey`. True when it posted. */
async function postFallback(projectId: string, sessionId: string, text: string, claimKey: string, threadRootId?: string | null): Promise<boolean> {
  if (!(await claimThreadCreate(claimKey, 24 * 60 * 60_000))) return false;
  const binding = await loadAgentBinding(projectId, sessionId);
  await postAsAgent(binding, { text, ...(threadRootId ? { threadRootId } : {}) });
  return true;
}

/**
 * A turn of a Kortix channel session ended. Returns true when this session is
 * a Kortix channel session (the end is handled here, never by another platform).
 */
export async function relayKortixTurnEnd(
  sessionId: string,
  status: 'idle' | 'error',
  errorInfo: TurnErrorInfo | undefined,
  finalText: string | undefined,
  followUp: { messageId: string; source: () => Promise<string | null> } | undefined,
): Promise<boolean> {
  const [session] = await db
    .select({ projectId: projectSessions.projectId, metadata: projectSessions.metadata })
    .from(projectSessions)
    .where(eq(projectSessions.sessionId, sessionId))
    .limit(1);
  if (!session || !kortixChannelMeta(session.metadata)) return false;
  if (!isTerminalEnd(status, errorInfo)) return true;
  try {
    const classified = status === 'error' ? classifyTurnError(errorInfo) : null;
    const answer = status === 'idle' ? finalText?.trim() : undefined;
    const runs = (await activeSessionRunRows(sessionId)).filter((run) => run.state === 'working');
    if (runs.length > 0) {
      const newest = runs[runs.length - 1]!;
      // Since the first run was queued: a post that landed before its turn-begin relay still counts.
      const since = runs.map((run) => run.createdAt).sort()[0]!;
      if (answer && !(await postedSince(sessionId, since))) {
        await postFallback(session.projectId, sessionId, answer, `kortix:fallback:${newest.runId}`, newest.threadRootId);
      }
      await settleSessionRuns(sessionId, classified ? (classified.aborted ? 'stopped' : 'failed') : 'done', classified && !classified.aborted ? runErrorText(errorInfo) : null);
      return true;
    }
    // No run: a turn the platform started for the thread (a colleague's report) still answers it.
    if (answer && followUp) {
      const source = await followUp.source().catch(() => null);
      if (!source || !THREAD_FOLLOW_UP_SOURCES.has(source)) return true;
      const since = await turnStartedAt(sessionId, followUp.messageId);
      if (since && (await postedSince(sessionId, since))) return true;
      await postFallback(session.projectId, sessionId, answer, `kortix:turn-reply:${sessionId}:${followUp.messageId}`);
    }
  } catch (error) {
    logger.warn('[kortix-channel] turn end not applied', { sessionId, status, error: String(error) });
  }
  return true;
}
