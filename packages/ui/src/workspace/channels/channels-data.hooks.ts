'use client';

import { type ChannelMessage, type ChannelOverviewSpace, retryChannelAgentRun, stopChannelAgentRun } from '@kortix/sdk';
import {
  useChannelActions,
  useChannelInbox as useSdkChannelInbox,
  useChannelMessages,
  useChannelOverview,
  useChannelStream,
  useChannelThread,
  useChannelTyping,
  useChannelTypingSignal,
} from '@kortix/sdk/react';
import { useMutation } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { errorToast, successToast } from '../../primitives/toast';
import { useTranslations } from '../../i18n';

import { uiRoutes } from '../../lib/routes';
import type {
  ConversationState,
  InboxEntry,
  InboxState,
  InboxTab,
  SendInput,
  SidebarConversation,
  SidebarData,
  ThreadState,
} from './channels-data';
import { normalizeEmoji } from './composer/completions';
import { authorOf, messageView, runView, type WireMessage } from './model/adapters';
import { directName, toggleReaction } from './model/conversation';
import type { AgentRunView, MessageView, ReactionView, TypingView } from './model/types';
import { type ChannelDirectory, useChannelDirectory } from './use-directory';

/** No per-thread read positions yet: the overview counts unread threads per space only. */
const NO_THREADS: ReadonlySet<string> = new Set();

/** Read positions go to the server at most this often. */
const READ_FLUSH_MS = 800;

/* ── One stream per workspace ───────────────────────────────────────────── */

// replica-local: which mounted component owns each workspace's stream.
const streamOwners = new Map<string, symbol>();
// replica-local: components waiting to take over a released stream.
const streamWaiters = new Map<string, Set<() => void>>();

/**
 * Keeps exactly one channel stream open per workspace, whichever channel
 * surfaces are mounted (the sidebar, a channel, the inbox): the first owns it,
 * and when it unmounts the next one takes over.
 */
export function useChannelStreamOnce(projectId: string | null | undefined): void {
  const id = useRef(Symbol('channel-stream')).current;
  const [owner, setOwner] = useState(false);
  useEffect(() => {
    if (!projectId) return;
    const claim = () => {
      if (streamOwners.has(projectId)) return false;
      streamOwners.set(projectId, id);
      setOwner(true);
      return true;
    };
    const waiters = streamWaiters.get(projectId) ?? new Set();
    streamWaiters.set(projectId, waiters);
    const wake = () => {
      if (claim()) waiters.delete(wake);
    };
    if (!claim()) waiters.add(wake);
    return () => {
      waiters.delete(wake);
      if (streamOwners.get(projectId) === id) {
        streamOwners.delete(projectId);
        setOwner(false);
        for (const next of [...waiters]) next();
      }
    };
  }, [projectId, id]);
  useChannelStream(projectId, { enabled: owner });
}

/* ── Mapping ───────────────────────────────────────────────────────────── */

function toView(message: ChannelMessage, directory: ChannelDirectory): MessageView {
  const view = messageView(message as unknown as WireMessage, directory, directory.someone);
  if (message.failed) return { ...view, delivery: 'failed' };
  if (message.pending) return { ...view, delivery: 'sending' };
  return view;
}

function hrefOfSpace(projectId: string, space: { space_id: string; kind: string; slug?: string | null; dm_agent_name?: string | null } | undefined, builtinAgent: (name: string) => boolean): string {
  if (!space) return uiRoutes().project(projectId);
  if (space.kind === 'channel') return uiRoutes().channel(projectId, space.slug ?? '');
  if (space.kind === 'dm' && space.dm_agent_name) {
    return builtinAgent(space.dm_agent_name) ? `${uiRoutes().project(projectId)}/chat` : uiRoutes().dm(projectId, space.dm_agent_name);
  }
  return uiRoutes().direct(projectId, space.space_id);
}

/* ── Sidebar ───────────────────────────────────────────────────────────── */

export function useSidebarConversations(projectId: string): SidebarData {
  useChannelStreamOnce(projectId);
  const directory = useChannelDirectory(projectId);
  const overview = useChannelOverview(projectId);
  const actionsNow = useChannelActions(projectId, { selfUserId: directory.viewerId });
  const act = useRef(actionsNow);
  act.current = actionsNow;
  const markRead = useCallback((row: SidebarConversation) => {
    if (row.lastSeq > 0 && !row.spaceId.startsWith('agent:')) act.current.markRead.mutate({ spaceId: row.spaceId, input: { seq: row.lastSeq } });
  }, []);
  const setMuted = useCallback((row: SidebarConversation, muted: boolean) => {
    if (!row.spaceId.startsWith('agent:')) act.current.markRead.mutate({ spaceId: row.spaceId, input: { muted } });
  }, []);
  return useMemo<SidebarData>(() => {
    const bySpace = new Map((overview.data?.spaces ?? []).map((space) => [space.space_id, space]));
    const base = (entry: ChannelOverviewSpace | undefined) => ({
      unread: entry?.unread_count ?? 0,
      mentions: entry?.mention_count ?? 0,
      muted: entry?.muted ?? false,
      working: (entry?.working_runs ?? []).map((run) => runView(run, directory)),
      lastActivityAt: entry?.last_message_at ?? null,
      lastSeq: entry?.last_seq ?? 0,
    });
    const agents: SidebarConversation[] = directory.agents
      .filter((agent) => agent.status !== 'off')
      .map((agent) => {
        const entry = agent.chatSpaceId ? bySpace.get(agent.chatSpaceId) : undefined;
        return {
          spaceId: agent.chatSpaceId ?? `agent:${agent.name}`,
          kind: 'dm' as const,
          name: agent.label,
          href: agent.builtin ? `${uiRoutes().project(projectId)}/chat` : uiRoutes().dm(projectId, agent.name),
          isPrivate: true,
          agentName: agent.name,
          paused: agent.status === 'paused',
          people: [],
          ...base(entry),
        };
      });
    const channels: SidebarConversation[] = directory.spaces
      .filter((space) => space.kind === 'channel' && !space.archived_at && space.is_member !== false)
      .sort((a, b) => (a.slug ?? a.name).localeCompare(b.slug ?? b.name))
      .map((space) => ({
        spaceId: space.space_id,
        kind: 'channel' as const,
        name: space.slug ?? space.name,
        href: uiRoutes().channel(projectId, space.slug ?? ''),
        isPrivate: space.visibility === 'private',
        people: [],
        ...base(bySpace.get(space.space_id)),
      }));
    const directs: SidebarConversation[] = (overview.data?.spaces ?? [])
      .filter((space) => space.kind === 'direct')
      .sort((a, b) => (b.last_message_at ?? '').localeCompare(a.last_message_at ?? ''))
      .map((space) => {
        const others = space.participant_ids.filter((id) => id !== directory.viewerId);
        const people = others.map((id) => authorOf('person', id, directory, directory.someone));
        return {
          spaceId: space.space_id,
          kind: 'direct' as const,
          name: directName(people.map((person) => person.name)) ?? directory.someone,
          href: uiRoutes().direct(projectId, space.space_id),
          isPrivate: true,
          people,
          ...base(space),
        };
      });
    return {
      agents,
      channels,
      directs,
      inboxUnread: overview.data?.inbox_unread ?? 0,
      markRead,
      setMuted,
      ready: directory.ready,
      error: overview.error,
      retry: () => void overview.refetch(),
    };
  }, [overview.data, overview.error, overview.refetch, directory, projectId, markRead, setMuted]);
}

/* ── One conversation ──────────────────────────────────────────────────── */

/** Reactions the viewer just changed, shown until the server's copy lands. */
function useReactionOverlay() {
  const [overlay, setOverlay] = useState<Map<string, ReactionView[]>>(() => new Map());
  const set = useCallback((messageId: string, reactions: ReactionView[] | null) => {
    setOverlay((current) => {
      const next = new Map(current);
      if (reactions) next.set(messageId, reactions);
      else next.delete(messageId);
      return next;
    });
  }, []);
  return [overlay, set] as const;
}

/** Sends the highest read position per space and thread, at most every 800 ms. */
function useReadFlusher(projectId: string, spaceId: string | null | undefined, markRead: { mutate: ReturnType<typeof useChannelActions>['markRead']['mutate'] }) {
  const pending = useRef(new Map<string, number>());
  const sent = useRef(new Map<string, number>());
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flush = useCallback(() => {
    timer.current = null;
    if (!spaceId) return;
    for (const [key, seq] of pending.current) {
      if ((sent.current.get(key) ?? -1) >= seq) continue;
      sent.current.set(key, seq);
      const threadRootId = key === '' ? undefined : key;
      markRead.mutate({ spaceId, input: { seq, ...(threadRootId ? { thread_root_id: threadRootId } : {}) } });
    }
    pending.current.clear();
  }, [markRead, spaceId]);
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);
  useEffect(() => {
    pending.current.clear();
    sent.current.clear();
  }, [projectId, spaceId]);
  return useCallback(
    (seq: number, threadRootId?: string | null) => {
      const key = threadRootId ?? '';
      if ((pending.current.get(key) ?? -1) >= seq || (sent.current.get(key) ?? -1) >= seq) return;
      pending.current.set(key, seq);
      if (!timer.current) timer.current = setTimeout(flush, READ_FLUSH_MS);
    },
    [flush],
  );
}

export function useConversation(projectId: string, spaceId: string | null | undefined, beforeSend?: () => Promise<void>): ConversationState {
  useChannelStreamOnce(projectId);
  const directory = useChannelDirectory(projectId);
  const page = useChannelMessages(projectId, spaceId);
  const overview = useChannelOverview(projectId);
  const actionsNow = useChannelActions(projectId, { selfUserId: directory.viewerId });
  // Mutation objects change every render: callbacks read the latest through a ref, so the state stays stable.
  const act = useRef(actionsNow);
  act.current = actionsNow;
  const actions = useMemo(
    () => ({
      post: { mutate: (...args: Parameters<typeof actionsNow.post.mutate>) => act.current.post.mutate(...args) },
      edit: { mutateAsync: (...args: Parameters<typeof actionsNow.edit.mutateAsync>) => act.current.edit.mutateAsync(...args) },
      remove: { mutateAsync: (...args: Parameters<typeof actionsNow.remove.mutateAsync>) => act.current.remove.mutateAsync(...args) },
      react: { mutate: (...args: Parameters<typeof actionsNow.react.mutate>) => act.current.react.mutate(...args) },
      unreact: { mutate: (...args: Parameters<typeof actionsNow.unreact.mutate>) => act.current.unreact.mutate(...args) },
      markRead: { mutate: (...args: Parameters<typeof actionsNow.markRead.mutate>) => act.current.markRead.mutate(...args) },
    }),
    [],
  );
  const typingIds = useChannelTyping(projectId, spaceId, null);
  const tRun = useTranslations('channels.agentRun');
  // Stop and Retry: the run's new state arrives on the stream (`agent_run.updated`).
  const stopRun = useMutation({ mutationFn: (runId: string) => stopChannelAgentRun(projectId, runId) });
  const retryRun = useMutation({ mutationFn: (runId: string) => retryChannelAgentRun(projectId, runId) });
  const runControls = useRef({ stopRun, retryRun });
  runControls.current = { stopRun, retryRun };
  const stop = useCallback(
    (run: AgentRunView) =>
      runControls.current.stopRun.mutate(run.id, {
        onSuccess: () => successToast(tRun('stopped', { name: run.agentLabel })),
        onError: () => errorToast(tRun('stopFailed', { name: run.agentLabel })),
      }),
    [tRun],
  );
  const retry = useCallback(
    (run: AgentRunView) => runControls.current.retryRun.mutate(run.id, { onError: () => errorToast(tRun('retryFailed', { name: run.agentLabel })) }),
    [tRun],
  );
  const typingSignal = useChannelTypingSignal(projectId, spaceId, null);
  const [overlay, setOverlay] = useReactionOverlay();
  const entry = overview.data?.spaces.find((space) => space.space_id === spaceId);

  // The "New" line: the read position the first time this conversation loaded on this visit.
  const [readAtEntry, setReadAtEntry] = useState<{ spaceId: string; seq: number } | null>(null);
  if (spaceId && entry && readAtEntry?.spaceId !== spaceId) setReadAtEntry({ spaceId, seq: entry.last_read_seq });
  const lastReadSeq = readAtEntry && readAtEntry.spaceId === spaceId ? readAtEntry.seq : null;

  const messages = useMemo(
    () =>
      page.messages
        .filter((message) => !message.deleted_at)
        .map((message) => {
          const view = toView(message, directory);
          const mine = overlay.get(view.id);
          return mine ? { ...view, reactions: mine } : view;
        }),
    [page.messages, directory, overlay],
  );
  const flushRead = useReadFlusher(projectId, spaceId, actions.markRead);
  const lastSeq = page.lastSeq;

  const typing = useMemo<TypingView[]>(
    () => typingIds.map((userId) => ({ userId, name: directory.personName(userId) ?? directory.someone, threadRootId: null, at: Date.now() })),
    [typingIds, directory],
  );

  const send = useCallback(
    async (input: SendInput) => {
      if (!spaceId) return;
      await beforeSend?.();
      actions.post.mutate({
        spaceId,
        input: {
          text: input.text,
          ...(input.threadRootId ? { thread_root_id: input.threadRootId } : {}),
          ...(input.alsoInChannel ? { also_in_channel: true } : {}),
          ...(input.attachments?.length ? { attachments: input.attachments.map((file) => ({ name: file.name, ...(file.url ? { url: file.url } : {}), ...(file.mime ? { mime: file.mime } : {}), ...(file.size ? { size: file.size } : {}) })) } : {}),
        },
      });
    },
    [spaceId, beforeSend, actions.post],
  );

  const react = useCallback(
    (message: MessageView, emoji: string, add: boolean) => {
      const clean = normalizeEmoji(emoji);
      const viewerName = directory.viewerId ? (directory.personName(directory.viewerId) ?? directory.someone) : directory.someone;
      setOverlay(message.id, toggleReaction(message.reactions, clean, add, viewerName));
      const settle = () => setOverlay(message.id, null);
      if (add) actions.react.mutate({ messageId: message.id, emoji: clean }, { onSettled: settle });
      else actions.unreact.mutate({ messageId: message.id, emoji: clean }, { onSettled: settle });
    },
    [actions.react, actions.unreact, directory, setOverlay],
  );

  const { isLoading, error, refetch, hasMoreBefore, loadingOlder, loadOlder } = page;
  const runs = useMemo(() => (entry?.working_runs ?? []).map((run) => runView(run, directory)), [entry?.working_runs, directory]);
  const participants = useMemo(() => entry?.participant_ids ?? [], [entry?.participant_ids]);
  return useMemo<ConversationState>(
    () => ({
      messages,
      isLoading,
      error,
      retry: () => void refetch(),
      hasOlder: hasMoreBefore,
      loadingOlder,
      loadOlder: () => void loadOlder(),
      lastReadSeq,
      runs,
      typing,
      unreadThreads: NO_THREADS,
      participants,
      send,
      retrySend: (message) => {
        if (!spaceId || !message.clientId) return;
        actions.post.mutate({
          spaceId,
          input: { text: message.text, client_id: message.clientId, ...(message.threadRootId ? { thread_root_id: message.threadRootId } : {}), ...(message.alsoInChannel ? { also_in_channel: true } : {}) },
        });
      },
      edit: async (messageId, text) => {
        await actions.edit.mutateAsync({ messageId, text });
      },
      remove: async (messageId) => {
        await actions.remove.mutateAsync(messageId);
      },
      react,
      markRead: flushRead,
      markUnread: (message) => {
        if (!spaceId) return;
        actions.markRead.mutate({ spaceId, input: { seq: message.seq, mark_unread: true, ...(message.threadRootId ? { thread_root_id: message.threadRootId } : {}) } });
        setReadAtEntry({ spaceId, seq: message.seq - 1 });
      },
      markAllRead: () => {
        if (spaceId && lastSeq > 0) flushRead(lastSeq);
      },
      typingPing: () => typingSignal(),
      stopRun: stop,
      retryRun: retry,
    }),
    [messages, isLoading, error, refetch, hasMoreBefore, loadingOlder, loadOlder, lastReadSeq, runs, typing, participants, send, spaceId, actions, react, flushRead, lastSeq, typingSignal, stop, retry],
  );
}

/** One thread: its root and replies, live, and the people typing in it. */
export function useThread(projectId: string, spaceId: string, rootId: string): ThreadState & { typing: TypingView[]; typingPing: () => void } {
  const directory = useChannelDirectory(projectId);
  const thread = useChannelThread(projectId, spaceId, rootId);
  const typingIds = useChannelTyping(projectId, spaceId, rootId);
  const typingPing = useChannelTypingSignal(projectId, spaceId, rootId);
  const root = useMemo(() => (thread.data?.root ? toView(thread.data.root, directory) : null), [thread.data?.root, directory]);
  const replies = useMemo(() => (thread.data?.replies ?? []).filter((reply) => !reply.deleted_at).map((reply) => toView(reply, directory)), [thread.data?.replies, directory]);
  const typing = useMemo<TypingView[]>(
    () => typingIds.map((userId) => ({ userId, name: directory.personName(userId) ?? directory.someone, threadRootId: rootId, at: Date.now() })),
    [typingIds, directory, rootId],
  );
  return {
    root,
    replies,
    isLoading: thread.isLoading,
    error: thread.error,
    retry: () => void thread.refetch(),
    lastReadSeq: null,
    typing,
    typingPing,
  };
}

/* ── Inbox ─────────────────────────────────────────────────────────────── */

export function useChannelInbox(projectId: string, tab: InboxTab, unreadOnly: boolean): InboxState {
  useChannelStreamOnce(projectId);
  const directory = useChannelDirectory(projectId);
  const inbox = useSdkChannelInbox(projectId, { tab, unread: unreadOnly });
  const overview = useChannelOverview(projectId);
  const actions = useChannelActions(projectId, { selfUserId: directory.viewerId });
  const [read, setRead] = useState<Set<string>>(() => new Set());
  const builtin = useCallback((name: string) => directory.agents.some((agent) => agent.name === name && agent.builtin), [directory.agents]);

  const entries = useMemo<InboxEntry[]>(() => {
    const overviewById = new Map((overview.data?.spaces ?? []).map((space) => [space.space_id, space]));
    return (inbox.data?.items ?? []).map((item, index) => {
      const space = directory.spaceById(item.space_id);
      const message = toView(item.message, directory);
      const participants = overviewById.get(item.space_id)?.participant_ids ?? [];
      const place = space?.kind === 'channel'
        ? `#${space.slug ?? space.name}`
        : space?.kind === 'dm' && space.dm_agent_name
          ? directory.agentName(space.dm_agent_name)
          : (directName(participants.filter((id) => id !== directory.viewerId).map((id) => directory.personName(id) ?? directory.someone)) ?? directory.someone);
      const base = hrefOfSpace(projectId, space ?? (participants.length ? { space_id: item.space_id, kind: 'direct' } : undefined), builtin);
      const params = new URLSearchParams();
      if (message.threadRootId) params.set('thread', message.threadRootId);
      params.set('message', message.id);
      const key = `${item.kind}:${item.message.message_id}:${item.reaction?.emoji ?? ''}:${index}`;
      const reactor = item.reaction
        ? item.reaction.agent_name
          ? authorOf('agent', item.reaction.agent_name, directory, directory.someone)
          : item.reaction.user_id
            ? authorOf('person', item.reaction.user_id, directory, directory.someone)
            : null
        : null;
      return {
        key,
        kind: item.kind,
        spaceId: item.space_id,
        message,
        unread: item.unread && !read.has(key),
        at: item.at,
        place,
        href: `${base}?${params.toString()}`,
        reactionEmoji: item.reaction?.emoji ?? null,
        reactionBy: reactor,
      };
    }).filter((entry) => !(unreadOnly && !entry.unread));
  }, [inbox.data, overview.data, directory, read, projectId, builtin, unreadOnly]);

  return {
    entries,
    isLoading: inbox.isLoading,
    error: inbox.error,
    retry: () => void inbox.refetch(),
    markRead: (entry) => {
      setRead((current) => new Set(current).add(entry.key));
      if (entry.unread && entry.message.seq < Number.MAX_SAFE_INTEGER) {
        actions.markRead.mutate({ spaceId: entry.spaceId, input: { seq: entry.message.seq, ...(entry.message.threadRootId ? { thread_root_id: entry.message.threadRootId } : {}) } });
      }
    },
    markAllRead: () => {
      setRead(new Set(entries.map((entry) => entry.key)));
      actions.markAllRead.mutate(undefined, { onSuccess: () => void inbox.refetch() });
    },
  };
}

/* ── Person DMs ────────────────────────────────────────────────────────── */

/** Opens or reuses the DM with exactly these people, posts the first message, and returns the DM's space id. */
export function useOpenDirect(projectId: string): (input: { userIds: string[]; text: string }) => Promise<string> {
  const directory = useChannelDirectory(projectId);
  const actions = useChannelActions(projectId, { selfUserId: directory.viewerId });
  return useCallback(
    async ({ userIds, text }) => {
      const result = await actions.openDirect.mutateAsync({ user_ids: userIds });
      await actions.post.mutateAsync({ spaceId: result.space_id, input: { text } });
      return result.space_id;
    },
    [actions.openDirect, actions.post],
  );
}
