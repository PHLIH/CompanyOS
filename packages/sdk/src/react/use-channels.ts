'use client';

/**
 * Channels v2 hooks (flag `channels`): a channel's messages, a thread, the
 * overview (unread and mentions), the inbox, search, the person's actions,
 * typing, and ONE workspace stream that keeps every cache here current.
 *
 * Mount `useChannelStream(projectId)` once per workspace view (the sidebar
 * is a good home). Every other hook reads the caches it writes, so a mounted
 * channel or thread updates live with no polling.
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  addChannelReaction,
  deleteChannelMessage,
  editChannelMessage,
  getChannelInbox,
  getChannelOverview,
  getChannelThread,
  listChannelMessages,
  markAllChannelsRead,
  markChannelRead,
  newChannelClientId,
  openDirectMessage,
  postChannelMessage,
  removeChannelReaction,
  searchChannels,
  sendChannelTyping,
  type ChannelDirectInput,
  type ChannelInboxTab,
  type ChannelMessagePage,
  type ChannelMessagePostInput,
  type ChannelReadInput,
} from '../core/rest/projects-client/channel-messages';
import { openChannelStream } from '../core/stream/channel-stream';
import {
  applyChannelStreamEvent,
  channelTypingSnapshot,
  insertOptimisticChannelMessage,
  settleOptimisticChannelMessage,
  subscribeChannelTyping,
  TYPING_TTL_MS,
} from './channel-cache';
import { contract } from './query-contracts';
import { qk } from './query-keys';


const live = contract('live');
const inventory = contract('inventory');

/**
 * The newest page of a space's top-level messages, kept current by
 * `useChannelStream`. `loadOlder()` prepends the page before the first one.
 * Pass `null` while the `channels` flag is off: nothing loads.
 */
export function useChannelMessages(projectId: string | null | undefined, spaceId: string | null | undefined, options: { limit?: number } = {}) {
  const client = useQueryClient();
  const key = qk.project.channelMessages(projectId ?? '', spaceId ?? '');
  const query = useQuery({
    queryKey: key,
    queryFn: () => listChannelMessages(projectId as string, spaceId as string, { limit: options.limit }),
    enabled: !!projectId && !!spaceId,
    ...live,
  });
  const [loadingOlder, setLoadingOlder] = useState(false);
  const loadOlder = useCallback(async () => {
    const page = client.getQueryData<ChannelMessagePage>(key);
    const first = page?.messages.find((message) => !message.pending);
    if (!projectId || !spaceId || !page || !page.has_more_before || !first) return;
    setLoadingOlder(true);
    try {
      const older = await listChannelMessages(projectId, spaceId, { beforeSeq: first.seq, limit: options.limit });
      client.setQueryData<ChannelMessagePage>(key, (current) =>
        current
          ? {
              ...current,
              has_more_before: older.has_more_before,
              messages: [...older.messages.filter((m) => !current.messages.some((held) => held.message_id === m.message_id)), ...current.messages],
            }
          : current,
      );
    } finally {
      setLoadingOlder(false);
    }
    // `key` is derived from projectId and spaceId.
  }, [client, projectId, spaceId, options.limit]);
  return {
    ...query,
    messages: query.data?.messages ?? [],
    hasMoreBefore: query.data?.has_more_before ?? false,
    lastSeq: query.data?.last_seq ?? 0,
    loadOlder,
    loadingOlder,
  };
}

/** One thread (root and replies), kept current by `useChannelStream`. */
export function useChannelThread(projectId: string | null | undefined, spaceId: string | null | undefined, rootMessageId: string | null | undefined) {
  return useQuery({
    queryKey: qk.project.channelThread(projectId ?? '', spaceId ?? '', rootMessageId ?? ''),
    queryFn: () => getChannelThread(projectId as string, spaceId as string, rootMessageId as string),
    enabled: !!projectId && !!spaceId && !!rootMessageId,
    ...live,
  });
}

/** Unread, mention and thread counts per space, and the working agent runs. */
export function useChannelOverview(projectId: string | null | undefined) {
  return useQuery({
    queryKey: qk.project.channelOverview(projectId ?? ''),
    queryFn: () => getChannelOverview(projectId as string),
    enabled: !!projectId,
    ...inventory,
  });
}

/** The activity inbox: one tab, all or unread only. */
export function useChannelInbox(projectId: string | null | undefined, options: { tab?: ChannelInboxTab; unread?: boolean } = {}) {
  const tab = options.tab ?? 'all';
  const unread = options.unread === true;
  return useQuery({
    queryKey: qk.project.channelInbox(projectId ?? '', tab, unread),
    queryFn: () => getChannelInbox(projectId as string, { tab, unread }),
    enabled: !!projectId,
    ...inventory,
  });
}

/** Messages, channels, people and agents matching `q` (trimmed; empty loads nothing). */
export function useChannelSearch(projectId: string | null | undefined, q: string) {
  const query = q.trim();
  return useQuery({
    queryKey: qk.project.channelSearch(projectId ?? '', query),
    queryFn: () => searchChannels(projectId as string, query),
    enabled: !!projectId && query.length > 0,
    placeholderData: (previous) => previous,
    ...inventory,
  });
}

/**
 * The person's channel actions. `post` shows the message at once (a
 * `pending` copy) and swaps in the server copy by `client_id`; a refused
 * post stays with `failed: true`, and posting again with its `client_id`
 * retries it. `selfUserId` is the signed-in person (the pending copy's author).
 */
export function useChannelActions(projectId: string | null | undefined, options: { selfUserId?: string | null } = {}) {
  const client = useQueryClient();
  const pid = () => {
    if (!projectId) throw new Error('No workspace');
    return projectId;
  };
  const refreshCounts = () => client.invalidateQueries({ queryKey: qk.project.channelOverview(projectId ?? '') });
  return {
    post: useMutation({
      mutationFn: (args: { spaceId: string; input: Omit<ChannelMessagePostInput, 'client_id'> & { client_id?: string } }) =>
        postChannelMessage(pid(), args.spaceId, { ...args.input, client_id: args.input.client_id as string }),
      onMutate: (args) => {
        args.input.client_id ??= newChannelClientId();
        insertOptimisticChannelMessage(client, pid(), args.spaceId, { ...args.input, client_id: args.input.client_id }, options.selfUserId ?? null);
      },
      onSuccess: (result, args) =>
        settleOptimisticChannelMessage(client, pid(), args.spaceId, args.input.client_id!, args.input.thread_root_id ?? null, result.message),
      onError: (_error, args) =>
        settleOptimisticChannelMessage(client, pid(), args.spaceId, args.input.client_id!, args.input.thread_root_id ?? null, null),
    }),
    edit: useMutation({ mutationFn: (args: { messageId: string; text: string }) => editChannelMessage(pid(), args.messageId, args.text) }),
    remove: useMutation({ mutationFn: (messageId: string) => deleteChannelMessage(pid(), messageId) }),
    react: useMutation({ mutationFn: (args: { messageId: string; emoji: string }) => addChannelReaction(pid(), args.messageId, args.emoji) }),
    unreact: useMutation({ mutationFn: (args: { messageId: string; emoji: string }) => removeChannelReaction(pid(), args.messageId, args.emoji) }),
    markRead: useMutation({
      mutationFn: (args: { spaceId: string; input?: ChannelReadInput }) => markChannelRead(pid(), args.spaceId, args.input ?? {}),
      onSuccess: refreshCounts,
    }),
    markAllRead: useMutation({ mutationFn: () => markAllChannelsRead(pid()), onSuccess: refreshCounts }),
    openDirect: useMutation({
      mutationFn: (input: ChannelDirectInput) => openDirectMessage(pid(), input),
      onSuccess: refreshCounts,
    }),
  };
}

/**
 * Tell the space the person is typing: call `onInput()` on every keystroke;
 * it sends at most every 3 s.
 */
export function useChannelTypingSignal(projectId: string | null | undefined, spaceId: string | null | undefined, threadRootId?: string | null) {
  const last = useRef(0);
  return useCallback(() => {
    if (!projectId || !spaceId) return;
    const now = Date.now();
    if (now - last.current < 3_000) return;
    last.current = now;
    void sendChannelTyping(projectId, spaceId, threadRootId ? { threadRootId } : {}).catch(() => undefined);
  }, [projectId, spaceId, threadRootId]);
}

/** The people typing in a space (or a thread of it) now. Needs `useChannelStream` mounted. */
export function useChannelTyping(projectId: string | null | undefined, spaceId: string | null | undefined, threadRootId?: string | null): string[] {
  const [, force] = useState(0);
  const read = () => (projectId && spaceId ? channelTypingSnapshot(projectId, spaceId, threadRootId ?? null).join(',') : '');
  const key = useSyncExternalStore(subscribeChannelTyping, read, () => '');
  // Expiry has no event: re-read once the newest indicator lapses.
  useEffect(() => {
    if (!key) return;
    const timer = setTimeout(() => force((n) => n + 1), TYPING_TTL_MS + 50);
    return () => clearTimeout(timer);
  }, [key]);
  return key ? key.split(',') : [];
}

/**
 * The workspace's ONE channel stream. Opens `GET /channels/stream` at the
 * overview's cursor, writes every frame into the channel caches, and refetches
 * them on `resync`. Returns whether the stream is connected.
 */
export function useChannelStream(projectId: string | null | undefined, options: { enabled?: boolean } = {}) {
  const client = useQueryClient();
  const enabled = !!projectId && (options.enabled ?? true);
  const [connected, setConnected] = useState(false);
  useEffect(() => {
    if (!enabled || !projectId) return;
    const overview = client.getQueryData<{ cursor: number }>(qk.project.channelOverview(projectId));
    const stream = openChannelStream({
      projectId,
      cursor: overview?.cursor ?? null,
      onEvent: (event) => applyChannelStreamEvent(client, projectId, event),
      onConnectionChange: setConnected,
    });
    return () => stream.close();
  }, [client, enabled, projectId]);
  return { connected };
}
