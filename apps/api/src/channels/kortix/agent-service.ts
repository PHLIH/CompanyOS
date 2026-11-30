/**
 * What an agent does in a channel from its own session (Channels v2): post,
 * react, edit and delete its own posts, read the history, a thread and search.
 * `kortix messages` calls these through the agent routes (agent-routes.ts)
 * with the session's own token.
 *
 * A session reaches only the conversations it is bound to: its `chat_threads`
 * rows of platform `kortix` (one per thread and agent, D3), and their spaces.
 * The default destination is the bound thread (or the top level of an agent
 * DM). A post carries the session, and the message its turn answers
 * (`request_message_id`), so an agent mention in it wakes that agent with the
 * hop count of the request chain (bridge-dispatch.ts).
 */
import type { ChannelAgentRun, ChannelAttachment, ChannelMessage, ChannelReaction } from '@kortix/api-contract';
import { CHANNEL_LIMITS } from '@kortix/api-contract';
import { channelAgentRuns, channelMessages, chatThreads, projectSessions, projectSpaces } from '@kortix/db';
import { and, asc, desc, eq, ilike, inArray, isNull, lt, or } from 'drizzle-orm';
import { abortRuntimeTurn } from '../../projects/surface';
import { db } from '../../shared/db';
import { getAgentRun } from './agent-runs';
import { type DispatchResult, dispatchChannelMessage, dispatchSafely } from './bridge-dispatch';
import { rootOfConversationKey } from './bridge-rules';
import { deleteMessage, editMessage, postMessage, withReactions } from './messages';
import { kortixChannelMeta } from './port';
import { setReaction } from './reactions';
import { KORTIX_PLATFORM, type loadRun, setSessionStep, settleRun } from './runs-lifecycle';
import { serializeMessage } from './serialize';
import { ChannelError, messageNotFound, type SpaceRow } from './types';

export interface AgentConversation {
  space: SpaceRow;
  /** The thread the agent answers in; null: the top level of an agent DM. */
  replyRootId: string | null;
}

export interface AgentBinding {
  projectId: string;
  sessionId: string;
  agentName: string;
  /** Newest first. The first is the default destination. */
  conversations: AgentConversation[];
  spaces: Map<string, SpaceRow>;
}

const notBound = () =>
  new ChannelError(403, 'not_bound', 'This session answers in no Kortix channel. Only a session a channel message started posts with `kortix messages`.');
const outsideBinding = () =>
  new ChannelError(403, 'not_bound', 'This session reaches only the channels and threads that woke it. Use a thread or channel this session answers in.');

/** The conversations `sessionId` answers in, or a 403 `not_bound`. */
export async function loadAgentBinding(projectId: string, sessionId: string): Promise<AgentBinding> {
  const [session] = await db
    .select({ metadata: projectSessions.metadata, agentName: projectSessions.agentName })
    .from(projectSessions)
    .where(and(eq(projectSessions.sessionId, sessionId), eq(projectSessions.projectId, projectId)))
    .limit(1);
  const meta = kortixChannelMeta(session?.metadata);
  if (!session || !meta) throw notBound();
  const threads = await db
    .select({ spaceId: chatThreads.platformTeamId, threadId: chatThreads.threadId })
    .from(chatThreads)
    .where(and(eq(chatThreads.sessionId, sessionId), eq(chatThreads.platform, KORTIX_PLATFORM), eq(chatThreads.projectId, projectId)))
    .orderBy(desc(chatThreads.lastMessageAt));
  const pairs = threads.length > 0
    ? threads.map((thread) => ({ spaceId: thread.spaceId, replyRootId: rootOfConversationKey(thread.threadId) }))
    : [{ spaceId: meta.space_id, replyRootId: meta.thread_root_id }];
  const spaceRows = await db
    .select()
    .from(projectSpaces)
    .where(and(eq(projectSpaces.projectId, projectId), inArray(projectSpaces.spaceId, [...new Set(pairs.map((pair) => pair.spaceId))])));
  const spaces = new Map(spaceRows.map((space) => [space.spaceId, space]));
  const conversations = pairs.flatMap((pair) => {
    const space = spaces.get(pair.spaceId);
    return space ? [{ space, replyRootId: pair.replyRootId }] : [];
  });
  if (conversations.length === 0) throw notBound();
  return { projectId, sessionId, agentName: meta.agent, conversations, spaces };
}

function boundSpace(binding: AgentBinding, spaceId: string | undefined): SpaceRow {
  if (!spaceId) return binding.conversations[0]!.space;
  const space = binding.spaces.get(spaceId);
  if (!space) throw outsideBinding();
  return space;
}

/** A message of a bound space; 404 otherwise, so another space's id is never confirmed. */
async function boundMessage(binding: AgentBinding, messageId: string): Promise<typeof channelMessages.$inferSelect> {
  const [row] = await db
    .select()
    .from(channelMessages)
    .where(and(eq(channelMessages.messageId, messageId), eq(channelMessages.projectId, binding.projectId)))
    .limit(1);
  if (!row || !binding.spaces.has(row.spaceId)) throw messageNotFound();
  return row;
}

/** The message the session's current turn answers: its newest active run's trigger, else its newest run's. */
export async function currentRequest(sessionId: string): Promise<string | null> {
  const [active] = await db
    .select({ trigger: channelAgentRuns.triggerMessageId })
    .from(channelAgentRuns)
    .where(and(eq(channelAgentRuns.sessionId, sessionId), inArray(channelAgentRuns.state, ['queued', 'working'])))
    .orderBy(desc(channelAgentRuns.createdAt))
    .limit(1);
  if (active?.trigger) return active.trigger;
  const [latest] = await db
    .select({ trigger: channelAgentRuns.triggerMessageId })
    .from(channelAgentRuns)
    .where(eq(channelAgentRuns.sessionId, sessionId))
    .orderBy(desc(channelAgentRuns.createdAt))
    .limit(1);
  return latest?.trigger ?? null;
}

export interface AgentPostInput {
  text: string;
  /** A bound space; default: the bound conversation's. */
  spaceId?: string;
  /** A thread root of that space; default: the bound thread. */
  threadRootId?: string;
  /** Post at the top level of the space instead of the thread. */
  toChannel?: boolean;
  attachments?: ChannelAttachment[];
  clientId?: string;
}

export interface AgentPostResult {
  message: ChannelMessage;
  created: boolean;
  /** The agents the post woke, and the ones it named that did not wake. */
  woke: DispatchResult;
}

/** Post as the session's agent, then wake the agents the post mentions. */
export async function postAsAgent(binding: AgentBinding, input: AgentPostInput): Promise<AgentPostResult> {
  const space = boundSpace(binding, input.spaceId);
  const conversation = binding.conversations.find((entry) => entry.space.spaceId === space.spaceId) ?? null;
  let threadRootId: string | null;
  if (input.toChannel) threadRootId = null;
  else if (input.threadRootId) {
    const root = await boundMessage(binding, input.threadRootId);
    if (root.spaceId !== space.spaceId) throw outsideBinding();
    threadRootId = root.threadRootId ?? root.messageId;
  } else threadRootId = conversation?.replyRootId ?? null;
  const posted = await postMessage({
    space,
    author: { kind: 'agent', agentName: binding.agentName, sessionId: binding.sessionId },
    text: Array.from(input.text).slice(0, CHANNEL_LIMITS.text_chars).join(''),
    threadRootId,
    attachments: input.attachments,
    clientId: input.clientId ?? null,
    requestMessageId: await currentRequest(binding.sessionId),
  });
  const woke = posted.created ? await dispatchSafely(posted.message) : { runs: [], skipped: [] };
  return { ...posted, woke };
}

/** The agent's reaction on a message of a bound space. */
export async function reactAsAgent(binding: AgentBinding, messageId: string, emoji: string, add: boolean): Promise<{ message_id: string; reactions: ChannelReaction[]; changed: boolean }> {
  await boundMessage(binding, messageId);
  const result = await setReaction({ projectId: binding.projectId, messageId, emoji, actor: { kind: 'agent', agentName: binding.agentName }, add });
  return { message_id: result.messageId, reactions: result.reactions, changed: result.changed };
}

export async function editAsAgent(binding: AgentBinding, messageId: string, text: string): Promise<ChannelMessage> {
  await boundMessage(binding, messageId);
  return editMessage(binding.projectId, messageId, { kind: 'agent', agentName: binding.agentName, sessionId: binding.sessionId }, text);
}

export async function deleteAsAgent(binding: AgentBinding, messageId: string): Promise<void> {
  await boundMessage(binding, messageId);
  await deleteMessage(binding.projectId, messageId, { kind: 'agent', agentName: binding.agentName, sessionId: binding.sessionId });
}

/** The newest top-level messages of a bound space, oldest first. */
export async function agentHistory(binding: AgentBinding, opts: { spaceId?: string; beforeSeq?: number; limit?: number }): Promise<{ space_id: string; messages: ChannelMessage[]; has_more: boolean }> {
  const space = boundSpace(binding, opts.spaceId);
  const limit = Math.max(1, Math.min(CHANNEL_LIMITS.page_messages, opts.limit ?? 30));
  const rows = await db
    .select()
    .from(channelMessages)
    .where(
      and(
        eq(channelMessages.spaceId, space.spaceId),
        or(isNull(channelMessages.threadRootId), eq(channelMessages.alsoInChannel, true)),
        isNull(channelMessages.deletedAt),
        opts.beforeSeq !== undefined ? lt(channelMessages.seq, opts.beforeSeq) : undefined,
      ),
    )
    .orderBy(desc(channelMessages.seq))
    .limit(limit + 1);
  return { space_id: space.spaceId, messages: await withReactions(rows.slice(0, limit).reverse()), has_more: rows.length > limit };
}

/** A thread of a bound space: its root and replies, oldest first. Default: the bound thread. */
export async function agentThread(binding: AgentBinding, rootId?: string): Promise<{ space_id: string; root: ChannelMessage; replies: ChannelMessage[]; has_more: boolean }> {
  const id = rootId ?? binding.conversations[0]!.replyRootId;
  if (!id) throw new ChannelError(422, 'channel_invalid', 'This conversation is the top level of a direct message: read it with `kortix messages read`.');
  const message = await boundMessage(binding, id);
  const root = message.threadRootId ? await boundMessage(binding, message.threadRootId) : message;
  const replies = await db
    .select()
    .from(channelMessages)
    .where(and(eq(channelMessages.threadRootId, root.messageId), isNull(channelMessages.deletedAt)))
    .orderBy(asc(channelMessages.seq))
    .limit(CHANNEL_LIMITS.thread_replies + 1);
  const [rootMessage, ...replyMessages] = await withReactions([root, ...replies.slice(0, CHANNEL_LIMITS.thread_replies)]);
  return { space_id: root.spaceId, root: rootMessage!, replies: replyMessages, has_more: replies.length > CHANNEL_LIMITS.thread_replies };
}

/** Messages of the bound spaces whose text holds `query`, newest first. */
export async function agentSearch(binding: AgentBinding, query: string, limit = 20): Promise<{ query: string; messages: ChannelMessage[] }> {
  const words = query.trim();
  if (!words) throw new ChannelError(422, 'channel_invalid', 'Search needs words: kortix messages search "<words>".');
  const pattern = `%${words.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  const rows = await db
    .select()
    .from(channelMessages)
    .where(and(inArray(channelMessages.spaceId, [...binding.spaces.keys()]), isNull(channelMessages.deletedAt), ilike(channelMessages.text, pattern)))
    .orderBy(desc(channelMessages.createdAt))
    .limit(Math.max(1, Math.min(CHANNEL_LIMITS.search_results, limit)));
  return { query: words, messages: await withReactions(rows) };
}

/** The conversations this session answers in, for `kortix messages channels`. */
export function bindingView(binding: AgentBinding) {
  return {
    session_id: binding.sessionId,
    agent: binding.agentName,
    conversations: binding.conversations.map((conversation) => ({
      space_id: conversation.space.spaceId,
      kind: conversation.space.kind,
      name: conversation.space.kind === 'channel' ? `#${conversation.space.slug ?? conversation.space.name}` : conversation.space.name,
      thread_root_id: conversation.replyRootId,
    })),
  };
}

/** The working line of the session's runs (`kortix messages step`). */
export async function agentStep(binding: AgentBinding, step: string): Promise<{ runs: number }> {
  return { runs: await setSessionStep(binding.sessionId, step) };
}

type RunRow = NonNullable<Awaited<ReturnType<typeof loadRun>>>;

/**
 * Stop a run (a person's Stop): a working run's turn is aborted exactly as the
 * session's Stop button aborts it, and the run is `stopped` at once. 409
 * `run_finished` for a run that already ended.
 */
export async function stopAgentRun(run: RunRow, stoppedBy: string): Promise<ChannelAgentRun> {
  if (run.state !== 'queued' && run.state !== 'working') throw new ChannelError(409, 'run_finished', 'This run already ended.');
  if (run.state === 'working' && run.sessionId) await abortRuntimeTurn(run.sessionId, { requestedStop: true, stoppedBy });
  const stopped = (await settleRun(run, 'stopped')) ?? (await getAgentRun(run.runId));
  if (!stopped) throw new ChannelError(404, 'run_not_found', 'Agent run not found.');
  return stopped;
}

/** Wake the run's agent again on the same message: a new run. 409 while the run is active or its message is gone. */
export async function retryAgentRun(run: RunRow): Promise<ChannelAgentRun> {
  if (run.state === 'queued' || run.state === 'working') throw new ChannelError(409, 'run_active', 'This run is still going. Stop it first.');
  const [trigger] = run.triggerMessageId
    ? await db.select().from(channelMessages).where(eq(channelMessages.messageId, run.triggerMessageId)).limit(1)
    : [];
  if (!trigger || trigger.deletedAt) throw new ChannelError(409, 'message_deleted', 'The message this run answered is gone.');
  const result = await dispatchChannelMessage(serializeMessage(trigger), { only: run.agentName });
  const next = result.runs[0];
  if (next) return next;
  const reason = result.skipped[0]?.reason ?? 'not_callable';
  throw new ChannelError(
    409,
    reason,
    reason === 'rate_limit' ? 'This agent started too many runs in the last minute. Retry in a moment.' : `${run.agentName} cannot be called here any more.`,
  );
}
