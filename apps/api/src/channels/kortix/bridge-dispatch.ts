/**
 * The agent bridge's intake (Channels v2): after a message commits, decide
 * which agents it wakes (bridge-rules.ts), record each wake (a `queued` run
 * with the agent's 👀), and put it on the durable queue that routes it into the
 * agent's own session (port.ts). A person's post and an agent's post
 * (`kortix messages send`, the turn-end fallback) both come through here.
 *
 * A mentioned agent that is not in the channel joins it ("Agents you mention
 * join this channel when you send"). Never throws: a refused or failed wake is
 * logged, and the post stands.
 */
import type { ChannelAgentRun, ChannelMessage } from '@kortix/api-contract';
import { channelAgentRuns, channelMessages, projectSpaces } from '@kortix/db';
import { and, count, eq, gt, sql } from 'drizzle-orm';
import { resolveFeatureFlag } from '../../feature-flags/registry';
import { logger } from '../../lib/logger';
import { callableAgentNames, loadProjectAgents } from '../../projects/surface';
import { db } from '../../shared/db';
import { projectsView } from '../../workspaces/rows';
import { type BridgeAuthor, AGENT_HOPS_MAX, addressedAgents, agentHops, conversationKey, hopAllowed, rateAllowed } from './bridge-rules';
import { emitChannelEventsNow } from './events';
import { enqueueRunDispatch, threadSessionAgents } from './port';
import { queueRun } from './runs-lifecycle';

export interface DispatchResult {
  runs: ChannelAgentRun[];
  /** Agents the message named that did not wake, with why. */
  skipped: Array<{ agent: string; reason: 'not_callable' | 'self' | 'hop_limit' | 'rate_limit' | 'channels_off' }>;
}

function authorOf(message: ChannelMessage): BridgeAuthor {
  if (message.author_kind === 'person' && message.author_user_id) return { kind: 'person', userId: message.author_user_id };
  if (message.author_kind === 'agent' && message.author_agent_name) return { kind: 'agent', agentName: message.author_agent_name };
  return { kind: 'system' };
}

/** How many agent posts lead to `message` through `request_message_id`, read up to the hop limit. */
async function hopsOf(message: ChannelMessage): Promise<number> {
  const chain = new Map<string, { authorKind: string; requestMessageId: string | null }>();
  let next = message.request_message_id;
  for (let step = 0; next && step <= AGENT_HOPS_MAX; step++) {
    const [row] = await db
      .select({ id: channelMessages.messageId, authorKind: channelMessages.authorKind, requestMessageId: channelMessages.requestMessageId })
      .from(channelMessages)
      .where(eq(channelMessages.messageId, next))
      .limit(1);
    if (!row) break;
    chain.set(row.id, { authorKind: row.authorKind, requestMessageId: row.requestMessageId });
    if (row.authorKind !== 'agent') break;
    next = row.requestMessageId;
  }
  return agentHops({ authorKind: message.author_kind, requestMessageId: message.request_message_id }, (id) => chain.get(id) ?? null);
}

async function runsInLastMinute(projectId: string, agentName: string): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(channelAgentRuns)
    .where(
      and(
        eq(channelAgentRuns.projectId, projectId),
        eq(channelAgentRuns.agentName, agentName),
        gt(channelAgentRuns.createdAt, sql`now() - interval '1 minute'`),
      ),
    );
  return Number(row?.n ?? 0);
}

/** Add agents to a channel's members; emits `space.updated`. Only a channel or a person DM has agent members. */
async function joinAgents(space: typeof projectSpaces.$inferSelect, agents: readonly string[]): Promise<void> {
  if (space.kind === 'dm') return;
  const missing = agents.filter((name) => !space.agents.includes(name));
  if (missing.length === 0) return;
  await db
    .update(projectSpaces)
    .set({
      // Appended, so the channel's first agent stays its first.
      agents: [...space.agents, ...missing],
      updatedAt: new Date(),
    })
    .where(eq(projectSpaces.spaceId, space.spaceId));
  await emitChannelEventsNow([{ projectId: space.projectId, spaceId: space.spaceId, type: 'space.updated', payload: { reason: 'agents_joined' } }]);
}

/**
 * Wake the agents `message` addresses. `only`: wake just this agent, whatever
 * the message names (Retry of one run).
 */
export async function dispatchChannelMessage(message: ChannelMessage, opts: { only?: string } = {}): Promise<DispatchResult> {
  const result: DispatchResult = { runs: [], skipped: [] };
  const [space] = await db.select().from(projectSpaces).where(eq(projectSpaces.spaceId, message.space_id)).limit(1);
  if (!space) return result;
  const [project] = await db.select().from(projectsView).where(eq(projectsView.projectId, space.projectId)).limit(1);
  if (!project) return result;
  if (!resolveFeatureFlag(project.metadata, 'channels')) {
    result.skipped.push(...message.mentions.agents.map((agent) => ({ agent, reason: 'channels_off' as const })));
    return result;
  }
  const callable = callableAgentNames(await loadProjectAgents(project, { forceRefresh: 'tip-proof' }));
  const author = authorOf(message);
  const kind = space.kind as 'channel' | 'dm' | 'direct';
  const addressing = opts.only
    ? { agents: callable.has(opts.only) ? [opts.only] : [], refused: callable.has(opts.only) ? [] : [{ agent: opts.only, reason: 'not_callable' as const }] }
    : addressedAgents({
        spaceKind: kind,
        dmAgentName: space.dmAgentName,
        author,
        mentionedAgents: message.mentions.agents,
        threadRootId: message.thread_root_id,
        threadAgents:
          author.kind === 'person' && message.thread_root_id && message.mentions.agents.length === 0
            ? await threadSessionAgents(space.spaceId, message.thread_root_id)
            : [],
        callable,
      });
  result.skipped.push(...addressing.refused);
  if (addressing.agents.length === 0) return result;
  if (author.kind === 'agent' && !opts.only && !hopAllowed(await hopsOf(message))) {
    result.skipped.push(...addressing.agents.map((agent) => ({ agent, reason: 'hop_limit' as const })));
    logger.info('[kortix-channel] agent chain at its hop limit; no agent woken', { messageId: message.message_id, agents: addressing.agents });
    return result;
  }
  // Mentioned agents join the channel when the message is sent.
  if (author.kind !== 'system') await joinAgents(space, message.mentions.agents.filter((name) => addressing.agents.includes(name)));
  for (const agent of addressing.agents) {
    if (!rateAllowed(await runsInLastMinute(space.projectId, agent))) {
      result.skipped.push({ agent, reason: 'rate_limit' });
      logger.warn('[kortix-channel] agent over its run rate; not woken', { projectId: space.projectId, agent, messageId: message.message_id });
      continue;
    }
    const key = conversationKey({ spaceKind: kind, threadRootId: message.thread_root_id, messageId: message.message_id, agentName: agent });
    const run = await queueRun({
      projectId: space.projectId,
      spaceId: space.spaceId,
      threadRootId: key.replyRootId,
      agentName: agent,
      triggerMessageId: message.message_id,
    });
    result.runs.push(run);
    await enqueueRunDispatch({ projectId: space.projectId, runId: run.run_id, spaceId: space.spaceId, conversation: key.threadId, seq: message.seq });
  }
  return result;
}

/** `dispatchChannelMessage` that never throws (a post's route must still answer). */
export async function dispatchSafely(message: ChannelMessage, opts: { only?: string } = {}): Promise<DispatchResult> {
  try {
    return await dispatchChannelMessage(message, opts);
  } catch (error) {
    logger.warn('[kortix-channel] dispatch failed', { messageId: message.message_id, error: String(error) });
    return { runs: [], skipped: [] };
  }
}
