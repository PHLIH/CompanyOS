/**
 * The Channels v2 live stream: `GET /workspaces/:id/channels/stream?cursor=`.
 *
 * One connection per workspace carries every change a person may see:
 * messages, reactions, thread summaries, agent runs, their read state, space
 * changes and typing. Every stored frame carries `event_id`; the stream
 * resumes at the last one after a drop, with a capped backoff. A `resync`
 * frame means the cursor fell out of the server's 24 h outbox: refetch what
 * the view holds (`onResync`), then continue. A `heartbeat` arrives every
 * 25 s; silence past `livenessMs` reconnects. A `403` or `404` ends the stream
 * for good (`onEnded`).
 *
 * The pure merge helpers (`upsertChannelMessage`, `applyChannelEventToPage`,
 * `applyChannelEventToThread`) keep a cached page or thread current. The React
 * hooks (`useChannelStream`) use them.
 *
 * Framework-free. Auth is the platform seam (`platformEventTransport`).
 */

import { platformConfig } from '../http/config';
import type {
  ChannelAgentRun,
  ChannelMessage,
  ChannelMessagePage,
  ChannelReaction,
  ChannelReadState,
  ChannelThread,
  ChannelThreadSummary,
} from '../rest/projects-client/channel-messages';
import { platformEventTransport } from './platform-event-transport';

interface ChannelEventBase {
  /** The outbox id. Null for `typing`, `ready`, `resync` and `heartbeat`. */
  event_id: number | null;
  space_id: string | null;
  at: string;
}

/** One frame of the channel stream. */
export type ChannelStreamEvent = ChannelEventBase &
  (
    | { type: 'message.created'; payload: { message: ChannelMessage } }
    | { type: 'message.updated'; payload: { message: ChannelMessage } }
    | { type: 'message.deleted'; payload: { message_id: string; thread_root_id: string | null; seq: number } }
    | {
        type: 'reaction.added' | 'reaction.removed';
        payload: { message_id: string; emoji: string; user_id: string | null; agent_name: string | null; reactions: ChannelReaction[] };
      }
    | { type: 'thread.updated'; payload: { thread: ChannelThreadSummary } }
    | { type: 'agent_run.updated'; payload: { run: ChannelAgentRun } }
    | { type: 'read.updated'; payload: { read_state: ChannelReadState } }
    | { type: 'space.updated'; payload: { reason: string } }
    | { type: 'typing'; payload: { user_id: string; thread_root_id: string | null } }
    | { type: 'resync'; payload: { reason: string; cursor: number } }
    | { type: 'ready'; payload: { cursor: number } }
    | { type: 'heartbeat'; payload: Record<string, never> }
  );

export type ChannelStreamEventType = ChannelStreamEvent['type'];

export interface ChannelStreamTiming {
  /** Reconnect delays in ms; the last one repeats. */
  backoffMs?: readonly number[];
  /** Silence after which a connection is dead. Three server heartbeats. */
  livenessMs?: number;
}

export interface ChannelStreamOptions {
  projectId: string;
  /** Resume after this event id. Absent: start at the newest event. */
  cursor?: number | null;
  onEvent: (event: ChannelStreamEvent) => void;
  /** The server could not replay the gap: refetch what the view holds. */
  onResync?: () => void;
  /** `true` on the first frame of a connection, `false` when it drops. */
  onConnectionChange?: (connected: boolean) => void;
  /** The server refused for good (`403` flag off or no access, `404`). The stream does not reconnect. */
  onEnded?: (status: number) => void;
  /** Test seam. */
  timing?: ChannelStreamTiming;
}

export interface ChannelStreamHandle {
  /** The last event id received, or null before the first. */
  cursor: () => number | null;
  connected: () => boolean;
  close: () => void;
}

const BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 20_000, 30_000];
const LIVENESS_MS = 75_000;

/** Open the workspace's channel stream. `close()` ends it. */
export function openChannelStream(options: ChannelStreamOptions): ChannelStreamHandle {
  const stop = new AbortController();
  let cursor: number | null = options.cursor ?? null;
  let connected = false;
  const backoff = options.timing?.backoffMs ?? BACKOFF_MS;
  const livenessMs = options.timing?.livenessMs ?? LIVENESS_MS;

  const setConnected = (next: boolean) => {
    if (connected === next) return;
    connected = next;
    try {
      options.onConnectionChange?.(next);
    } catch {
      // A listener must not end the stream.
    }
  };

  void (async () => {
    let failures = 0;
    while (!stop.signal.aborted) {
      const attempt = new AbortController();
      const end = () => attempt.abort();
      stop.signal.addEventListener('abort', end);
      let watchdog: ReturnType<typeof setTimeout> | undefined;
      const arm = () => {
        clearTimeout(watchdog);
        watchdog = setTimeout(end, livenessMs);
      };
      arm();
      try {
        const url = new URL(
          `${platformConfig().backendUrl.replace(/\/$/, '')}/workspaces/${encodeURIComponent(options.projectId)}/channels/stream`,
          (globalThis as { location?: { href?: string } }).location?.href,
        );
        if (cursor !== null) url.searchParams.set('cursor', String(cursor));
        const messages = platformEventTransport({
          url: url.href,
          headers: new Headers({ Accept: 'text/event-stream' }),
          signal: attempt.signal,
        });
        for await (const message of messages) {
          if (attempt.signal.aborted) break;
          arm();
          if (message.data === undefined) continue;
          let event: ChannelStreamEvent;
          try {
            event = JSON.parse(message.data) as ChannelStreamEvent;
          } catch {
            continue;
          }
          failures = 0;
          setConnected(true);
          if (typeof event.event_id === 'number') cursor = event.event_id;
          if (event.type === 'resync') {
            cursor = event.payload.cursor;
            try {
              options.onResync?.();
            } catch {
              // A listener must not end the stream.
            }
          }
          try {
            options.onEvent(event);
          } catch {
            // A listener must not end the stream.
          }
        }
      } catch (error) {
        const status = (error as { status?: unknown } | null)?.status;
        if (status === 403 || status === 404) {
          clearTimeout(watchdog);
          stop.signal.removeEventListener('abort', end);
          setConnected(false);
          options.onEnded?.(status);
          return;
        }
      }
      clearTimeout(watchdog);
      stop.signal.removeEventListener('abort', end);
      setConnected(false);
      if (stop.signal.aborted) break;
      const delay = backoff[Math.min(failures, backoff.length - 1)] ?? 1_000;
      failures += 1;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, delay);
        stop.signal.addEventListener('abort', () => {
          clearTimeout(timer);
          resolve();
        }, { once: true });
      });
    }
  })();

  return {
    cursor: () => cursor,
    connected: () => connected,
    close: () => stop.abort(),
  };
}

/**
 * Insert or replace `message` in a seq-ordered list. A server message with a
 * `client_id` replaces the optimistic post that carries the same one.
 */
export function upsertChannelMessage(list: readonly ChannelMessage[], message: ChannelMessage): ChannelMessage[] {
  const next = list.filter(
    (item) => item.message_id !== message.message_id && !(message.client_id && item.pending && item.client_id === message.client_id),
  );
  const existing = list.find((item) => item.message_id === message.message_id);
  // Reactions ride their own events: an edit event never wipes the ones the list holds.
  next.push(existing && message.reactions.length === 0 && existing.reactions.length > 0 ? { ...message, reactions: existing.reactions } : message);
  return next.sort((a, b) => a.seq - b.seq);
}

function patchMessage(list: readonly ChannelMessage[], messageId: string, patch: (message: ChannelMessage) => ChannelMessage): ChannelMessage[] | null {
  const at = list.findIndex((item) => item.message_id === messageId);
  if (at === -1) return null;
  const next = [...list];
  next[at] = patch(list[at]!);
  return next;
}

function applyThreadSummary(message: ChannelMessage, thread: ChannelThreadSummary): ChannelMessage {
  return { ...message, reply_count: thread.reply_count, last_reply_at: thread.last_reply_at, reply_participants: thread.reply_participants };
}

/** Whether the channel view shows a message: top-level, or a reply also sent to the channel. */
function inChannel(message: ChannelMessage): boolean {
  return message.thread_root_id === null || message.also_in_channel;
}

/** The page after `event`. Returns `page` itself when the event changes nothing in it. */
export function applyChannelEventToPage(page: ChannelMessagePage, event: ChannelStreamEvent): ChannelMessagePage {
  const spaceId = page.messages[0]?.space_id ?? event.space_id;
  if (event.space_id !== null && spaceId !== null && event.space_id !== spaceId) return page;
  switch (event.type) {
    case 'message.created':
    case 'message.updated': {
      const message = event.payload.message;
      const lastSeq = Math.max(page.last_seq, message.seq);
      if (!inChannel(message)) return lastSeq === page.last_seq ? page : { ...page, last_seq: lastSeq };
      // A page that does not reach the newest messages takes no new ones: they load when it scrolls there.
      if (event.type === 'message.created' && page.has_more_after) return { ...page, last_seq: lastSeq };
      if (event.type === 'message.updated' && !page.messages.some((item) => item.message_id === message.message_id)) return page;
      return { ...page, last_seq: lastSeq, messages: upsertChannelMessage(page.messages, message) };
    }
    case 'message.deleted': {
      const held = page.messages.find((item) => item.message_id === event.payload.message_id);
      if (!held) return page;
      // A root with replies stays as a tombstone so its thread keeps its place.
      if (held.reply_count > 0 && held.thread_root_id === null) {
        const messages = patchMessage(page.messages, held.message_id, (m) => ({ ...m, text: '', attachments: [], reactions: [], deleted_at: event.at }));
        return messages ? { ...page, messages } : page;
      }
      return { ...page, messages: page.messages.filter((item) => item.message_id !== held.message_id) };
    }
    case 'reaction.added':
    case 'reaction.removed': {
      const messages = patchMessage(page.messages, event.payload.message_id, (m) => ({ ...m, reactions: event.payload.reactions }));
      return messages ? { ...page, messages } : page;
    }
    case 'thread.updated': {
      const messages = patchMessage(page.messages, event.payload.thread.message_id, (m) => applyThreadSummary(m, event.payload.thread));
      return messages ? { ...page, messages } : page;
    }
    default:
      return page;
  }
}

/** The thread after `event`. Returns `thread` itself when the event changes nothing in it. */
export function applyChannelEventToThread(thread: ChannelThread, event: ChannelStreamEvent): ChannelThread {
  const rootId = thread.root.message_id;
  switch (event.type) {
    case 'message.created':
    case 'message.updated': {
      const message = event.payload.message;
      if (message.message_id === rootId) return { ...thread, root: { ...message, reactions: message.reactions.length ? message.reactions : thread.root.reactions } };
      if (message.thread_root_id !== rootId) return thread;
      if (event.type === 'message.updated' && !thread.replies.some((item) => item.message_id === message.message_id)) return thread;
      return { ...thread, replies: upsertChannelMessage(thread.replies, message) };
    }
    case 'message.deleted': {
      if (event.payload.message_id === rootId) return { ...thread, root: { ...thread.root, text: '', attachments: [], reactions: [], deleted_at: event.at } };
      if (!thread.replies.some((item) => item.message_id === event.payload.message_id)) return thread;
      return { ...thread, replies: thread.replies.filter((item) => item.message_id !== event.payload.message_id) };
    }
    case 'reaction.added':
    case 'reaction.removed': {
      if (event.payload.message_id === rootId) return { ...thread, root: { ...thread.root, reactions: event.payload.reactions } };
      const replies = patchMessage(thread.replies, event.payload.message_id, (m) => ({ ...m, reactions: event.payload.reactions }));
      return replies ? { ...thread, replies } : thread;
    }
    case 'thread.updated':
      return event.payload.thread.message_id === rootId ? { ...thread, root: applyThreadSummary(thread.root, event.payload.thread) } : thread;
    default:
      return thread;
  }
}
