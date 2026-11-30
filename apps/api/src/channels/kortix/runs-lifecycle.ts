/**
 * The life of an agent run in a channel (Channels v2), driven by the session's
 * own signals. Every write goes through `agent-runs.ts`, which emits
 * `agent_run.updated`.
 *
 *   queued   the bridge recorded the wake and put 👀 on the trigger message
 *   working  the session's turn began (`turn_accepted`, `turn_begin`), or the
 *            message steered into a turn that runs; `step` is the label people
 *            read ("Thinking", "Reading the thread", the agent's own
 *            `kortix messages step`)
 *   done     the turn ended; 👀 comes off
 *   failed   the turn ended in an error (the error text stays for Retry)
 *   stopped  a person pressed Stop, or the turn was aborted
 *
 * A run is matched to its session by `session_id`, written when the bridge
 * binds the thread, or on the first turn signal from the `chat_threads` rows of
 * the session (platform `kortix`). Never throws to a caller on the turn path.
 */
import type { ChannelAgentRun } from '@kortix/api-contract';
import { channelAgentRuns, chatThreads } from '@kortix/db';
import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import { logger } from '../../lib/logger';
import { db } from '../../shared/db';
import { createAgentRun, updateAgentRun } from './agent-runs';
import { rootOfConversationKey } from './bridge-rules';
import { setReaction } from './reactions';
import { serializeAgentRun } from './serialize';

/** The reaction an agent puts on the message it took (queued and working), removed when the run settles. */
export const SEEN_REACTION = '👀';
/** The step label of a run whose turn runs and has said nothing more. */
export const DEFAULT_STEP = 'Thinking';
/** Most characters of a step label. */
export const STEP_CHARS = 120;
/** Most characters of a stored run error. */
export const RUN_ERROR_CHARS = 500;

export const KORTIX_PLATFORM = 'kortix';
/** `project_sessions.metadata.source` of a session a Kortix channel message started. */
export const KORTIX_CHANNEL_SOURCE = 'kortix_channel';

export function isKortixChannelSession(metadata: unknown): boolean {
  return !!metadata && typeof metadata === 'object' && (metadata as Record<string, unknown>).source === KORTIX_CHANNEL_SOURCE;
}

/** One line, at most `max` characters. */
export function oneLineLabel(value: string, max: number): string {
  const flat = value.replace(/\s+/g, ' ').trim();
  const chars = Array.from(flat);
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : flat;
}

async function eyes(projectId: string, messageId: string | null, agentName: string, add: boolean): Promise<void> {
  if (!messageId) return;
  await setReaction({ projectId, messageId, emoji: SEEN_REACTION, actor: { kind: 'agent', agentName }, add }).catch((error: unknown) =>
    logger.warn('[kortix-channel] 👀 not changed', { messageId, agentName, add, error: String(error) }),
  );
}

/** Record a wake: a `queued` run, and the agent's 👀 on the trigger message. */
export async function queueRun(input: {
  projectId: string;
  spaceId: string;
  threadRootId: string | null;
  agentName: string;
  triggerMessageId: string;
}): Promise<ChannelAgentRun> {
  const run = await createAgentRun({ ...input, state: 'queued' });
  await eyes(input.projectId, input.triggerMessageId, input.agentName, true);
  return run;
}

type RunRow = typeof channelAgentRuns.$inferSelect;

async function sessionRuns(sessionId: string, states: ReadonlyArray<RunRow['state']>): Promise<RunRow[]> {
  return db
    .select()
    .from(channelAgentRuns)
    .where(and(eq(channelAgentRuns.sessionId, sessionId), inArray(channelAgentRuns.state, [...states])))
    .orderBy(asc(channelAgentRuns.createdAt));
}

/** The active runs (queued or working) of a session, oldest first. */
export async function activeSessionRuns(sessionId: string): Promise<ChannelAgentRun[]> {
  return (await activeSessionRunRows(sessionId)).map(serializeAgentRun);
}

/** The active run rows of a session, oldest first. */
export async function activeSessionRunRows(sessionId: string): Promise<RunRow[]> {
  return sessionRuns(sessionId, ['queued', 'working']);
}

/**
 * Give the session's id to the queued runs of the conversations the session
 * holds (`chat_threads`, platform `kortix`) that have none yet: a create the
 * lifecycle queued bound the thread after the bridge returned.
 */
export async function adoptSessionRuns(sessionId: string): Promise<void> {
  const threads = await db
    .select({ spaceId: chatThreads.platformTeamId, threadId: chatThreads.threadId })
    .from(chatThreads)
    .where(and(eq(chatThreads.sessionId, sessionId), eq(chatThreads.platform, KORTIX_PLATFORM)));
  for (const thread of threads) {
    const agent = thread.threadId.startsWith('dm:') ? thread.threadId.slice(3) : thread.threadId.slice(thread.threadId.indexOf(':') + 1);
    const root = rootOfConversationKey(thread.threadId);
    const orphans = await db
      .select({ runId: channelAgentRuns.runId })
      .from(channelAgentRuns)
      .where(
        and(
          eq(channelAgentRuns.spaceId, thread.spaceId),
          eq(channelAgentRuns.agentName, agent),
          root ? eq(channelAgentRuns.threadRootId, root) : isNull(channelAgentRuns.threadRootId),
          isNull(channelAgentRuns.sessionId),
          eq(channelAgentRuns.state, 'queued'),
        ),
      );
    for (const orphan of orphans) await updateAgentRun(orphan.runId, { sessionId });
  }
}

/**
 * The session's turn began, or read a steered message: its queued runs work
 * now. `step` defaults to "Thinking"; a working run keeps the label it has.
 */
export async function sessionTurnBegan(sessionId: string): Promise<void> {
  try {
    await adoptSessionRuns(sessionId);
    for (const run of await sessionRuns(sessionId, ['queued'])) {
      await updateAgentRun(run.runId, { state: 'working', step: DEFAULT_STEP });
    }
  } catch (error) {
    logger.warn('[kortix-channel] turn begin not applied to runs', { sessionId, error: String(error) });
  }
}

/** Set the working line of the session's working runs. Returns how many runs show it. */
export async function setSessionStep(sessionId: string, step: string): Promise<number> {
  const label = oneLineLabel(step, STEP_CHARS) || DEFAULT_STEP;
  const runs = await sessionRuns(sessionId, ['queued', 'working']);
  for (const run of runs) await updateAgentRun(run.runId, { state: 'working', step: label });
  return runs.length;
}

/**
 * The session's turn ended: its working runs settle, and their 👀 comes off.
 * Queued runs wait for the next turn (a prompt the end promoted). Returns the
 * runs it settled.
 */
export async function settleSessionRuns(
  sessionId: string,
  outcome: 'done' | 'failed' | 'stopped',
  error?: string | null,
): Promise<ChannelAgentRun[]> {
  const settled: ChannelAgentRun[] = [];
  for (const run of await sessionRuns(sessionId, ['working'])) {
    const next = await updateAgentRun(run.runId, {
      state: outcome,
      step: null,
      error: outcome === 'failed' ? oneLineLabel(error ?? 'The run failed.', RUN_ERROR_CHARS) : null,
    });
    if (!next) continue;
    settled.push(next);
    await eyes(run.projectId, run.triggerMessageId, run.agentName, false);
  }
  return settled;
}

/** Settle one run that no turn will end (stopped before it started, a refused route). */
export async function settleRun(run: Pick<RunRow, 'runId' | 'projectId' | 'triggerMessageId' | 'agentName'>, outcome: 'failed' | 'stopped' | 'done', error?: string | null): Promise<ChannelAgentRun | null> {
  const next = await updateAgentRun(run.runId, {
    state: outcome,
    step: null,
    error: outcome === 'failed' ? oneLineLabel(error ?? 'The run failed.', RUN_ERROR_CHARS) : null,
  });
  await eyes(run.projectId, run.triggerMessageId, run.agentName, false);
  return next;
}

/** A run row by id, in a workspace. */
export async function loadRun(projectId: string, runId: string): Promise<RunRow | null> {
  const [row] = await db
    .select()
    .from(channelAgentRuns)
    .where(and(eq(channelAgentRuns.runId, runId), eq(channelAgentRuns.projectId, projectId)))
    .limit(1);
  return row ?? null;
}
