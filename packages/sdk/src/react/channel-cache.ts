/**
 * The Channels v2 caches, kept current by the workspace stream
 * (`useChannelStream`): each stream frame is written into the query cache of
 * the pages, threads and overview it touches, so a mounted view re-renders
 * without a refetch. Counts the client cannot derive (unread, mentions, the
 * inbox) are refetched, at most once per {@link COUNTS_DEBOUNCE_MS}.
 *
 * Typing indicators live in a small store outside the query cache: they
 * expire after {@link TYPING_TTL_MS} and are cleared when that person's
 * message lands.
 */

import type { QueryClient } from '@tanstack/react-query';
import type {
  ChannelMessage,
  ChannelMessagePage,
  ChannelMessagePostInput,
  ChannelOverview,
  ChannelThread,
} from '../core/rest/projects-client/channel-messages';
import { applyChannelEventToPage, applyChannelEventToThread, upsertChannelMessage, type ChannelStreamEvent } from '../core/stream/channel-stream';
import { qk } from './query-keys';

export const TYPING_TTL_MS = 6_000;
const COUNTS_DEBOUNCE_MS = 400;

// replica-local: who types where, per workspace: `space|thread` → user → expiry (ms).
const typing = new Map<string, Map<string, Map<string, number>>>();
// replica-local: subscribers of the typing store.
const typingListeners = new Set<() => void>();
// replica-local: one pending counts refetch per workspace.
const countTimers = new Map<string, ReturnType<typeof setTimeout>>();

const typingKey = (spaceId: string, threadRootId: string | null) => `${spaceId}|${threadRootId ?? ''}`;

function notifyTyping(): void {
  for (const listener of [...typingListeners]) {
    try {
      listener();
    } catch {
      // A listener must not stop the others.
    }
  }
}

/** Subscribe to typing changes. Returns the unsubscribe. */
export function subscribeChannelTyping(listener: () => void): () => void {
  typingListeners.add(listener);
  return () => typingListeners.delete(listener);
}

/** The people typing in a space (or one of its threads) at `now`, sorted. */
export function channelTypingSnapshot(projectId: string, spaceId: string, threadRootId: string | null, now: number = Date.now()): string[] {
  const users = typing.get(projectId)?.get(typingKey(spaceId, threadRootId));
  if (!users) return [];
  return [...users.entries()].filter(([, expires]) => expires > now).map(([userId]) => userId).sort();
}

function setTyping(projectId: string, spaceId: string, threadRootId: string | null, userId: string, expires: number | null): void {
  const byKey = typing.get(projectId) ?? new Map<string, Map<string, number>>();
  typing.set(projectId, byKey);
  const key = typingKey(spaceId, threadRootId);
  const users = byKey.get(key) ?? new Map<string, number>();
  byKey.set(key, users);
  if (expires === null) {
    if (!users.delete(userId)) return;
  } else {
    users.set(userId, expires);
  }
  notifyTyping();
}

function scheduleCounts(client: QueryClient, projectId: string): void {
  if (countTimers.has(projectId)) return;
  countTimers.set(
    projectId,
    setTimeout(() => {
      countTimers.delete(projectId);
      void client.invalidateQueries({ queryKey: qk.project.channelOverview(projectId) });
      void client.invalidateQueries({ queryKey: [...qk.project.channelMessaging(projectId), 'inbox'] });
    }, COUNTS_DEBOUNCE_MS),
  );
}

function patchOverview(client: QueryClient, projectId: string, patch: (overview: ChannelOverview) => ChannelOverview): void {
  client.setQueryData<ChannelOverview>(qk.project.channelOverview(projectId), (overview) => (overview ? patch(overview) : overview));
}

/** Write one stream frame into the workspace's channel caches. */
export function applyChannelStreamEvent(client: QueryClient, projectId: string, event: ChannelStreamEvent, now: number = Date.now()): void {
  if (event.type === 'typing') {
    if (event.space_id) setTyping(projectId, event.space_id, event.payload.thread_root_id, event.payload.user_id, now + TYPING_TTL_MS);
    return;
  }
  if (event.type === 'heartbeat' || event.type === 'ready') return;
  if (event.type === 'resync') {
    void client.invalidateQueries({ queryKey: qk.project.channelMessaging(projectId) });
    return;
  }
  if (event.type === 'space.updated') {
    void client.invalidateQueries({ queryKey: qk.project.channelOverview(projectId) });
    void client.invalidateQueries({ queryKey: qk.project.spaces(projectId) });
    return;
  }

  const eventId = event.event_id;
  if (typeof eventId === 'number') patchOverview(client, projectId, (overview) => (eventId > overview.cursor ? { ...overview, cursor: eventId } : overview));

  if (event.type === 'agent_run.updated') {
    const run = event.payload.run;
    const active = run.state === 'queued' || run.state === 'working';
    patchOverview(client, projectId, (overview) => ({
      ...overview,
      spaces: overview.spaces.map((space) =>
        space.space_id !== run.space_id
          ? space
          : { ...space, working_runs: [...space.working_runs.filter((r) => r.run_id !== run.run_id), ...(active ? [run] : [])] },
      ),
    }));
    return;
  }

  if (event.type === 'read.updated') {
    const state = event.payload.read_state;
    if (state.thread_root_id === null) {
      patchOverview(client, projectId, (overview) => ({
        ...overview,
        spaces: overview.spaces.map((space) =>
          space.space_id === state.space_id ? { ...space, last_read_seq: state.last_read_seq, muted: state.muted } : space,
        ),
      }));
    }
    scheduleCounts(client, projectId);
    return;
  }

  const spaceId = event.space_id;
  if (!spaceId) return;
  client.setQueryData<ChannelMessagePage>(qk.project.channelMessages(projectId, spaceId), (page) => (page ? applyChannelEventToPage(page, event) : page));
  for (const [key, thread] of client.getQueriesData<ChannelThread>({ queryKey: [...qk.project.channelMessaging(projectId), 'thread', spaceId] })) {
    if (!thread) continue;
    const next = applyChannelEventToThread(thread, event);
    if (next !== thread) client.setQueryData(key, next);
  }
  if (event.type === 'message.created') {
    const message = event.payload.message;
    if (message.author_user_id) setTyping(projectId, spaceId, message.thread_root_id, message.author_user_id, null);
    patchOverview(client, projectId, (overview) => ({
      ...overview,
      spaces: overview.spaces.map((space) =>
        space.space_id === spaceId ? { ...space, last_seq: Math.max(space.last_seq, message.seq), last_message_at: message.created_at } : space,
      ),
    }));
  }
  scheduleCounts(client, projectId);
}

/**
 * Show a person's post at once: a `pending` copy at the end of the page (or
 * its thread) until the server copy, matched by `client_id`, replaces it.
 */
export function insertOptimisticChannelMessage(
  client: QueryClient,
  projectId: string,
  spaceId: string,
  input: Pick<ChannelMessagePostInput, 'text' | 'client_id' | 'thread_root_id' | 'also_in_channel' | 'attachments'>,
  selfUserId: string | null,
): ChannelMessage {
  const pending: ChannelMessage = {
    message_id: `pending:${input.client_id}`,
    space_id: spaceId,
    seq: Number.MAX_SAFE_INTEGER,
    thread_root_id: input.thread_root_id ?? null,
    author_kind: 'person',
    author_user_id: selfUserId,
    author_agent_name: null,
    session_id: null,
    request_message_id: null,
    text: input.text,
    mentions: { users: [], agents: [], spaces: [] },
    attachments: input.attachments ?? [],
    also_in_channel: input.also_in_channel === true,
    reply_count: 0,
    last_reply_at: null,
    reply_participants: [],
    reactions: [],
    client_id: input.client_id,
    edited_at: null,
    deleted_at: null,
    created_at: new Date().toISOString(),
    pending: true,
  };
  if (pending.thread_root_id === null || pending.also_in_channel) {
    client.setQueryData<ChannelMessagePage>(qk.project.channelMessages(projectId, spaceId), (page) =>
      page ? { ...page, messages: upsertChannelMessage(page.messages, pending) } : page,
    );
  }
  if (pending.thread_root_id) {
    client.setQueryData<ChannelThread>(qk.project.channelThread(projectId, spaceId, pending.thread_root_id), (thread) =>
      thread ? { ...thread, replies: upsertChannelMessage(thread.replies, pending) } : thread,
    );
  }
  return pending;
}

/** Put the server's copy of a post in place of its pending copy, or mark the pending copy failed (`message: null`). */
export function settleOptimisticChannelMessage(
  client: QueryClient,
  projectId: string,
  spaceId: string,
  clientId: string,
  threadRootId: string | null,
  message: ChannelMessage | null,
): void {
  const settle = (list: ChannelMessage[]) =>
    message ? upsertChannelMessage(list, message) : list.map((item) => (item.pending && item.client_id === clientId ? { ...item, failed: true } : item));
  client.setQueryData<ChannelMessagePage>(qk.project.channelMessages(projectId, spaceId), (page) => (page ? { ...page, messages: settle(page.messages) } : page));
  if (threadRootId) {
    client.setQueryData<ChannelThread>(qk.project.channelThread(projectId, spaceId, threadRootId), (thread) =>
      thread ? { ...thread, replies: settle(thread.replies) } : thread,
    );
  }
}
