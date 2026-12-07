/**
 * The agent asks for a person (`request_human`): a step only a person can do in
 * the session's browser (a sign-in with a code, a payment confirmation, a
 * CAPTCHA the browser cannot pass).
 *
 *   ask     ./session.ts requestHumanHandoff starts a Platinum handoff on the session's
 *           browser (the agent's input waits) and keeps it here, on the session row
 *           (`browser_request`). The agent ends its turn.
 *   person  the card under the call in the transcript opens the session's Cloud browser
 *           panel with control; Done there ends the handoff (./session.ts releaseSessionBrowser).
 *   resume  whoever sees the request end first takes it ({@link takeBrowserRequest}: one
 *           UPDATE, so one of them) and tells the agent through the session's prompt
 *           queue, as a connector sign-in does (../../notify-session.ts): Done at once,
 *           a timeout or a stopped browser at the next minute's sweep.
 *
 * A Browser account an agent added (`create_account`) resumes its session the same
 * way when the person presses Done on the sign-in (./accounts.ts completeConnect):
 * outcome `signed_in`.
 */
import { projectSessions } from '@kortix/db';
import { mintWireMessageIdAbove as mintWireMessageId } from '@kortix/sdk/wire-message-id';
import { eq, sql } from 'drizzle-orm';
import { logger } from '../../../lib/logger';
import type { SERVER_MANAGED_SESSION_METADATA_KEYS } from '../../../projects/surface';
import { db } from '../../../shared/db';

/** Server-managed: the session routes refuse a client write of it (projects/lib/session-metadata-keys.ts). */
const REQUEST_KEY = 'browser_request' satisfies (typeof SERVER_MANAGED_SESSION_METADATA_KEYS)[number];

/** The agent's open request: the Platinum handoff that holds its input, and why. */
export interface BrowserRequest {
  /** The Platinum handoff id (`hnd_…`). */
  id: string;
  browser_id: string;
  reason: string;
  requested_at: string;
  expires_at: string;
  /** The handoff's own control link, sealed with the project's key: the only link that may act during the handoff. Never returned as stored. */
  link?: string;
}

function parseRequest(value: unknown): BrowserRequest | null {
  const r = value as Partial<BrowserRequest> | null;
  if (!r || typeof r !== 'object' || typeof r.id !== 'string' || typeof r.browser_id !== 'string' || typeof r.reason !== 'string') return null;
  return {
    id: r.id,
    browser_id: r.browser_id,
    reason: r.reason,
    requested_at: typeof r.requested_at === 'string' ? r.requested_at : '',
    expires_at: typeof r.expires_at === 'string' ? r.expires_at : '',
    ...(typeof r.link === 'string' && r.link ? { link: r.link } : {}),
  };
}

/** The session's open request, if any. */
export async function readBrowserRequest(sessionId: string): Promise<BrowserRequest | null> {
  const [row] = await db
    .select({ request: sql<unknown>`${projectSessions.metadata}->${REQUEST_KEY}` })
    .from(projectSessions)
    .where(eq(projectSessions.sessionId, sessionId))
    .limit(1);
  return parseRequest(row?.request);
}

/** Keep the request on the session row (a newer one replaces an older one). */
export async function saveBrowserRequest(sessionId: string, request: BrowserRequest): Promise<void> {
  await db
    .update(projectSessions)
    .set({ metadata: sql`coalesce(${projectSessions.metadata}, '{}'::jsonb) || jsonb_build_object(${REQUEST_KEY}::text, ${JSON.stringify(request)}::jsonb)` })
    .where(eq(projectSessions.sessionId, sessionId));
}

/** Clear the request `handoffId` names and answer it, or null when another caller took it first (or it was never there). */
export async function takeBrowserRequest(sessionId: string, handoffId: string): Promise<BrowserRequest | null> {
  // The row as it was, locked, so the caller that clears it is the one that reads it.
  const rows = (await db.execute(sql`
    update kortix.project_sessions s
       set metadata = s.metadata - ${REQUEST_KEY}::text
      from (select session_id, metadata->${REQUEST_KEY}::text as request
              from kortix.project_sessions
             where session_id = ${sessionId}
               for update) old
     where s.session_id = old.session_id and old.request->>'id' = ${handoffId}
    returning old.request as request`)) as unknown as Array<{ request: unknown }>;
  return parseRequest(typeof rows[0]?.request === 'string' ? JSON.parse(rows[0].request) : rows[0]?.request);
}

type RequestOutcome = 'done' | 'timeout' | 'browser_stopped' | 'signed_in';

/** What the agent reads when the request ends. */
function browserRequestEndedPrompt(reason: string, outcome: RequestOutcome): string {
  const what = JSON.stringify(reason);
  if (outcome === 'done') {
    return `The person finished in the browser: ${what}. You have the browser again, on the same tab. Check the page first (agent-browser snapshot -i), then continue the task.`;
  }
  if (outcome === 'signed_in') {
    return `The person signed in to the Browser account ${what}. Open it with kortix connectors call kortix-browser open --account ${what} --secrets-to /tmp/browser.json, then continue the task.`;
  }
  if (outcome === 'timeout') {
    return `Nobody took over the browser for ${what} in time, so the request ended and you have the browser again. Tell the person what you still need from them, then stop.`;
  }
  return `The browser stopped while it waited for the person (${what}). Open it again and continue, or call request_human again if you still need them.`;
}

/**
 * Tell the agent its request ended, through the session's prompt queue: a
 * `steer` (a running turn reads it at its next step; a stopped session is woken
 * to deliver it). Once per request: the key is the handoff id. Best effort.
 */
export async function notifyBrowserRequestEnded(input: {
  sessionId: string;
  handoffId: string;
  reason: string;
  outcome: RequestOutcome;
  actorUserId: string | null;
}): Promise<void> {
  try {
    const [session] = await db
      .select({ projectId: projectSessions.projectId, accountId: projectSessions.accountId, metadata: projectSessions.metadata })
      .from(projectSessions)
      .where(eq(projectSessions.sessionId, input.sessionId))
      .limit(1);
    if (!session || typeof (session.metadata as Record<string, unknown> | null)?.deletedAt === 'string') return;
    const { enqueueContinueSessionCommand, drainSessionLifecycleQueue } = await import('../../../projects/surface');
    const text = browserRequestEndedPrompt(input.reason, input.outcome);
    const idempotencyKey = `browser-request:${input.sessionId}:${input.handoffId}`;
    await enqueueContinueSessionCommand({
      source: 'system:browser-request',
      projectId: session.projectId,
      accountId: session.accountId,
      sessionId: input.sessionId,
      actorUserId: input.actorUserId,
      text,
      // Harness context, not the person's words: the transcript shows it as a notice.
      parts: [{ type: 'text', text, synthetic: true }],
      idempotencyKey,
      clientMessageId: `browser-request:${input.handoffId}`,
      wireMessageId: mintWireMessageId({ nowMs: Date.now() }).id,
      remintOnDelivery: true,
      placement: 'composer',
      delivery: 'steer',
    });
    drainSessionLifecycleQueue({ idempotencyKey, burst: false }).catch(() => {});
    logger.info('[session-browser] request ended, session told', { session_id: input.sessionId, outcome: input.outcome });
  } catch (error) {
    logger.warn('[session-browser] could not tell the session its request ended', { session_id: input.sessionId, error: String(error).slice(0, 300) });
  }
}
