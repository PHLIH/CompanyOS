/**
 * Kortix's own channels on the conversation core (Channels v2): the same
 * mechanism as a Slack, Telegram or email message. One agent wake (a
 * `channel_agent_runs` row) is one durable job (`kortix.run.dispatch`, the
 * integration event inbox): it renders the envelope and calls
 * `routeChannelMessage` with the conversation key (space, thread root, agent).
 * `chat_threads` (platform `kortix`) binds that conversation to the agent's own
 * session: a follow-up in the thread continues the session, and a message into
 * a session that is mid-turn steers into the running turn (the prompt inbox).
 *
 * The session's visibility follows the channel (D6): a public channel's
 * sessions are the workspace's; an agent DM's is the person's; a private
 * channel's and a person DM's are restricted to its people (`project_session_grants`,
 * refreshed on each turn begin).
 */
import { channelMessages, projectSessionGrants, projectSessions, projectSpaceMembers, projectSpaces } from '@kortix/db';
import { MY_KORTIX_AGENT_NAME } from '@kortix/shared';
import { and, desc, eq, gt, inArray, lt, ne, or, sql } from 'drizzle-orm';
import { resolveFeatureFlag } from '../../feature-flags/registry';
import { type IntegrationEvent, emitIntegrationEvent, registerEventConsumer } from '../../integrations/event-inbox';
import { logger } from '../../lib/logger';
import { memberDisplayName, resolveUserIdentities } from '../../projects/surface';
import { db } from '../../shared/db';
import { registerSessionFailureNotifier } from '../../shared/session-failure-notifier';
import { projectsView } from '../../workspaces/rows';
import { type ChannelPort, type ChannelSessionPlan, type ChannelTarget, routeChannelMessage } from '../core/conversation';
import { findChatThread, threadCreateClaim } from '../core/threads';
import { updateAgentRun } from './agent-runs';
import { THREAD_CONTEXT_MAX, conversationKey } from './bridge-rules';
import { type EnvelopeMessage, type EnvelopeNames, kortixEnvelope } from './envelope';
import {
  KORTIX_CHANNEL_SOURCE,
  KORTIX_PLATFORM,
  activeSessionRunRows,
  adoptSessionRuns,
  loadRun,
  settleRun,
  sessionTurnBegan,
} from './runs-lifecycle';

/** The job type of one agent wake. */
export const RUN_DISPATCH_EVENT = 'kortix.run.dispatch';

/** The metadata block a Kortix channel session carries (`metadata.kortix_channel`). */
export interface KortixChannelSessionMeta {
  space_id: string;
  thread_root_id: string | null;
  agent: string;
}

type SpaceRow = typeof projectSpaces.$inferSelect;
type MessageRow = typeof channelMessages.$inferSelect;

/** Put one wake on the durable queue. Its conversation's wakes run in message order. */
export async function enqueueRunDispatch(input: {
  projectId: string;
  runId: string;
  spaceId: string;
  conversation: string;
  seq: number;
}): Promise<void> {
  await emitIntegrationEvent({
    id: input.runId,
    source: `kortix:${input.projectId}`,
    type: RUN_DISPATCH_EVENT,
    time: new Date().toISOString(),
    subject: `${input.spaceId}:${input.conversation}`,
    sequence: input.seq,
    projectId: input.projectId,
    data: { run_id: input.runId },
  });
}

/** Display names of these people, by lower-case user id. */
export async function peopleNames(userIds: Iterable<string>): Promise<Map<string, string>> {
  const ids = [...new Set([...userIds].map((id) => id.toLowerCase()))];
  const out = new Map<string, string>();
  if (ids.length === 0) return out;
  const identities = await resolveUserIdentities(ids).catch(() => new Map());
  for (const id of ids) {
    const identity = identities.get(id);
    out.set(id, identity ? memberDisplayName({ displayName: identity.displayName ?? null, email: identity.email ?? null }) || 'Someone' : 'Someone');
  }
  return out;
}

function toEnvelopeMessage(row: MessageRow): EnvelopeMessage {
  return {
    messageId: row.messageId,
    authorKind: row.authorKind,
    authorUserId: row.authorUserId,
    authorAgentName: row.authorAgentName,
    text: row.text,
    createdAt: row.createdAt,
  };
}

/**
 * The thread messages the agent's session has not seen: after the newest
 * trigger an earlier run of this agent in this thread delivered, before this
 * trigger, never the agent's own posts. The latest `THREAD_CONTEXT_MAX`.
 */
async function unseenThreadMessages(trigger: MessageRow, rootId: string, agentName: string, runId: string): Promise<{ rows: MessageRow[]; truncated: boolean }> {
  const [seen] = await db.execute<{ seq: string | number | null }>(sql`
    select max(m.seq) as seq
      from kortix.channel_agent_runs r
      join kortix.channel_messages m on m.message_id = r.trigger_message_id
     where r.thread_root_id = ${rootId}::uuid and r.agent_name = ${agentName} and r.run_id <> ${runId}::uuid
       and m.seq < ${trigger.seq}`).then((result) => (Array.isArray(result) ? result : ((result as { rows?: unknown[] }).rows ?? [])) as Array<{ seq: string | number | null }>);
  const after = seen?.seq === null || seen?.seq === undefined ? 0 : Number(seen.seq);
  const rows = await db
    .select()
    .from(channelMessages)
    .where(
      and(
        or(eq(channelMessages.messageId, rootId), eq(channelMessages.threadRootId, rootId)),
        lt(channelMessages.seq, trigger.seq),
        gt(channelMessages.seq, after),
        sql`${channelMessages.deletedAt} is null`,
        or(ne(channelMessages.authorKind, 'agent'), ne(channelMessages.authorAgentName, agentName)),
      ),
    )
    .orderBy(desc(channelMessages.seq))
    .limit(THREAD_CONTEXT_MAX + 1);
  return { rows: rows.slice(0, THREAD_CONTEXT_MAX).reverse(), truncated: rows.length > THREAD_CONTEXT_MAX };
}

/** The names an envelope needs: the people and spaces its messages mention or are written by. */
async function envelopeNames(rows: readonly MessageRow[]): Promise<EnvelopeNames> {
  const userIds = new Set<string>();
  const spaceIds = new Set<string>();
  for (const row of rows) {
    if (row.authorUserId) userIds.add(row.authorUserId);
    for (const id of row.mentions.users) userIds.add(id);
    for (const id of row.mentions.spaces) spaceIds.add(id);
  }
  const spaces = new Map<string, string>();
  if (spaceIds.size > 0) {
    const found = await db
      .select({ spaceId: projectSpaces.spaceId, slug: projectSpaces.slug, name: projectSpaces.name, kind: projectSpaces.kind })
      .from(projectSpaces)
      .where(inArray(projectSpaces.spaceId, [...spaceIds]));
    for (const space of found) spaces.set(space.spaceId.toLowerCase(), space.kind === 'channel' ? `#${space.slug ?? space.name}` : space.name);
  }
  return { users: await peopleNames(userIds), spaces };
}

/** The person a wake runs for: the author, or for an agent's post the person its session works for. */
async function runPerson(trigger: MessageRow): Promise<string | null> {
  if (trigger.authorKind === 'person') return trigger.authorUserId;
  if (!trigger.sessionId) return null;
  const [row] = await db
    .select({ createdBy: projectSessions.createdBy })
    .from(projectSessions)
    .where(eq(projectSessions.sessionId, trigger.sessionId))
    .limit(1);
  return row?.createdBy ?? null;
}

/** D6: who may open the agent's session ("View activity"). */
export function sessionVisibilityFor(space: Pick<SpaceRow, 'kind' | 'visibility'>): 'project' | 'private' | 'restricted' {
  if (space.kind === 'dm') return 'private';
  if (space.kind === 'direct') return 'restricted';
  return space.visibility === 'private' ? 'restricted' : 'project';
}

/**
 * A restricted session reads like its space: every member of the private
 * channel, every participant of the person DM. Written on each turn begin, so
 * a member who joined since sees it. Never throws.
 */
export async function syncSessionGrants(sessionId: string, meta: KortixChannelSessionMeta): Promise<void> {
  try {
    const [space] = await db.select({ kind: projectSpaces.kind, visibility: projectSpaces.visibility }).from(projectSpaces).where(eq(projectSpaces.spaceId, meta.space_id)).limit(1);
    if (!space || sessionVisibilityFor(space) !== 'restricted') return;
    const members = await db.select({ userId: projectSpaceMembers.userId }).from(projectSpaceMembers).where(eq(projectSpaceMembers.spaceId, meta.space_id));
    await db.transaction(async (tx) => {
      await tx.delete(projectSessionGrants).where(and(eq(projectSessionGrants.sessionId, sessionId), eq(projectSessionGrants.principalType, 'member')));
      if (members.length > 0) {
        await tx
          .insert(projectSessionGrants)
          .values(members.map((member) => ({ sessionId, principalType: 'member' as const, principalId: member.userId })))
          .onConflictDoNothing();
      }
    });
  } catch (error) {
    logger.warn('[kortix-channel] session grants not synced', { sessionId, error: String(error) });
  }
}

/** The `metadata.kortix_channel` block of a session row, or null. */
export function kortixChannelMeta(metadata: unknown): KortixChannelSessionMeta | null {
  const block = metadata && typeof metadata === 'object' ? (metadata as Record<string, unknown>).kortix_channel : null;
  if (!block || typeof block !== 'object') return null;
  const b = block as Record<string, unknown>;
  return typeof b.space_id === 'string' && typeof b.agent === 'string'
    ? { space_id: b.space_id, thread_root_id: typeof b.thread_root_id === 'string' ? b.thread_root_id : null, agent: b.agent }
    : null;
}

/**
 * A wake the core could not deliver ends its run with a reason people read.
 * The run's 👀 comes off; Retry routes the trigger again.
 */
function kortixPort(runId: string, projectId: string): ChannelPort {
  return {
    async notify(_target, notice) {
      const run = await loadRun(projectId, runId);
      if (!run) return;
      if (notice.kind === 'create_pending') return;
      const reason =
        notice.kind === 'create_failed'
          ? typeof notice.error.body.error === 'string'
            ? notice.error.body.error
            : 'The agent’s session could not start.'
          : notice.kind === 'create_in_flight'
            ? 'Another message is still starting this agent’s session. Retry in a moment.'
            : 'The agent’s session did not take the message.';
      await settleRun(run, 'failed', reason);
    },
  };
}

/** One wake, from its job. Throws to retry; on the last attempt the run fails instead. */
export async function handleRunDispatch(event: IntegrationEvent, attempt: { finalAttempt: boolean }): Promise<void> {
  const runId = String((event.data as { run_id?: unknown }).run_id ?? '');
  const run = await loadRun(event.projectId, runId);
  if (!run || (run.state !== 'queued' && run.state !== 'working') || !run.triggerMessageId) return;
  try {
    await routeRun(run, attempt);
  } catch (error) {
    if (!attempt.finalAttempt) throw error;
    logger.warn('[kortix-channel] wake failed on its last attempt', { runId, error: String(error) });
    await settleRun(run, 'failed', 'Kortix could not reach the agent. Retry in a moment.');
  }
}

async function routeRun(run: NonNullable<Awaited<ReturnType<typeof loadRun>>>, attempt: { finalAttempt: boolean }): Promise<void> {
  const [trigger] = await db.select().from(channelMessages).where(eq(channelMessages.messageId, run.triggerMessageId!)).limit(1);
  const [space] = await db.select().from(projectSpaces).where(eq(projectSpaces.spaceId, run.spaceId)).limit(1);
  const [project] = await db.select().from(projectsView).where(eq(projectsView.projectId, run.projectId)).limit(1);
  if (!trigger || trigger.deletedAt || !space || !project) {
    await settleRun(run, 'failed', 'The message is gone.');
    return;
  }
  if (!resolveFeatureFlag(project.metadata, 'channels')) {
    await settleRun(run, 'failed', 'Channels are off in this workspace.');
    return;
  }
  const kind = space.kind as 'channel' | 'dm' | 'direct';
  const key = conversationKey({ spaceKind: kind, threadRootId: trigger.threadRootId, messageId: trigger.messageId, agentName: run.agentName });
  const context = trigger.threadRootId ? await unseenThreadMessages(trigger, trigger.threadRootId, run.agentName, run.runId) : { rows: [], truncated: false };
  const names = await envelopeNames([trigger, ...context.rows]);
  const envelope = kortixEnvelope({
    space: { spaceId: space.spaceId, kind, slug: space.slug, name: space.name },
    trigger: toEnvelopeMessage(trigger),
    threadRootId: trigger.threadRootId,
    replyRootId: key.replyRootId,
    agentName: run.agentName,
    unseen: context.rows.map(toEnvelopeMessage),
    unseenTruncated: context.truncated,
    names,
  });
  const target: ChannelTarget = { platform: KORTIX_PLATFORM, workspaceId: space.spaceId, threadId: key.threadId, projectId: project.projectId, messageId: trigger.messageId };
  const meta: KortixChannelSessionMeta = { space_id: space.spaceId, thread_root_id: key.replyRootId, agent: run.agentName };
  const person = await runPerson(trigger);
  await routeChannelMessage(
    kortixPort(run.runId, project.projectId),
    {
      target,
      // One lifecycle key per wake (a run), never per message: Retry is a new run, and must deliver again.
      keys: {
        followUp: `kortix:${run.runId}`,
        create: `kortix:create:${run.runId}`,
        createClaim: threadCreateClaim(KORTIX_PLATFORM, project.projectId, space.spaceId, key.threadId),
      },
      followUp: envelope,
      plan: async (): Promise<ChannelSessionPlan | null> => ({
        project,
        ...(person ? { userId: person } : {}),
        visibility: sessionVisibilityFor(space),
        body: {
          agent_name: run.agentName === MY_KORTIX_AGENT_NAME ? MY_KORTIX_AGENT_NAME : run.agentName,
          // The title comes from the person's words, never the envelope.
          title_source: envelope.text.slice(0, 2_000),
        },
        metadata: { source: KORTIX_CHANNEL_SOURCE, kortix_channel: meta },
        prompt: envelope,
      }),
    },
    attempt,
  );
  const bound = await findChatThread(target, project.projectId);
  if (bound && run.sessionId !== bound.sessionId) await updateAgentRun(run.runId, { sessionId: bound.sessionId });
}

registerEventConsumer('kortix.', handleRunDispatch, { visibilityMs: 7 * 60_000, batch: 4 });

/**
 * A session's box did not start: its waiting runs fail with the reason (a
 * start the provider retries says so on the working line instead). Never throws.
 */
async function failRunsOnStartFailure(sessionId: string, message: string, failure?: { transient: boolean }): Promise<void> {
  try {
    await adoptSessionRuns(sessionId);
    for (const run of await activeSessionRunRows(sessionId)) {
      if (failure?.transient) await updateAgentRun(run.runId, { step: 'Waiting for a computer' });
      else await settleRun(run, 'failed', failure ? message : 'The agent’s computer did not start.');
    }
  } catch (error) {
    logger.warn('[kortix-channel] start failure not applied to runs', { sessionId, error: String(error) });
  }
}

registerSessionFailureNotifier(failRunsOnStartFailure);

/** Every session id a Kortix conversation bound, for one space's thread (a reply reaches its agents). */
export async function threadSessionAgents(spaceId: string, rootId: string): Promise<string[]> {
  const rows = await db.execute<{ thread_id: string }>(sql`
    select thread_id from kortix.chat_threads
     where platform = ${KORTIX_PLATFORM} and platform_team_id = ${spaceId} and thread_id like ${`${rootId}:%`}
     order by last_message_at asc`);
  const list = (Array.isArray(rows) ? rows : ((rows as { rows?: unknown[] }).rows ?? [])) as Array<{ thread_id: string }>;
  return list.map((row) => row.thread_id.slice(rootId.length + 1));
}

export { sessionTurnBegan };
