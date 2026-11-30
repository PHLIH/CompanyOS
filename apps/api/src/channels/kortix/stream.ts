/**
 * `GET /channels/stream?cursor=` (Channels v2): one SSE connection per client
 * that keeps every channel cache current.
 *
 * - Frames: `id: <event_id>` (stored events only), `event: <type>`,
 *   `data: <ChannelStreamEvent JSON>`. A `ready` frame opens the stream with
 *   the cursor it starts at.
 * - Cursor: `?cursor=` or `Last-Event-ID`. None: start at the newest event.
 *   A cursor the outbox no longer covers (older than 24 h, or ahead of it)
 *   gets one `resync` frame with the newest cursor: refetch, then continue.
 * - Wake: the `kortix_channel_events` NOTIFY of the workspace; a poll is the
 *   backstop (2 s without the LISTEN, 15 s with it).
 * - Access: an event about a space reaches only people who may read it, a
 *   person-addressed event only that person. The visible spaces are re-read
 *   every 30 s, on `space.updated`, and (at most every 5 s) on an event about a
 *   space the stream does not know yet.
 * - Typing frames come from `kortix_channel_typing` and carry no id.
 * - A `heartbeat` frame every 25 s keeps proxies from closing an idle stream
 *   and lets a client tell a dead connection from a quiet one.
 */
import type { ChannelStreamEvent } from '@kortix/api-contract';
import { isPgBroadcastListening, onChannelEventsNotify } from '../../shared/pg-broadcast';
import { listVisibleSpaces } from './access';
import { latestChannelEventId, oldestChannelEventId, readChannelEvents, type ChannelEventRow } from './events';
import { iso } from './serialize';
import { onTyping } from './typing';
import type { ChannelActor } from './types';

export const CHANNEL_STREAM_HEADERS = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache, no-transform',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no',
} as const;

const BATCH = 500;
const POLL_LISTENING_MS = 15_000;
const POLL_FALLBACK_MS = 2_000;
const VISIBLE_TTL_MS = 30_000;
const PING_MS = 25_000;
const UNKNOWN_SPACE_REFRESH_MS = 5_000;

/** The cursor a client sent: `?cursor=` beats `Last-Event-ID`. Null: none or not a number. */
export function parseStreamCursor(query: string | undefined, lastEventId: string | undefined): number | null {
  for (const raw of [query, lastEventId]) {
    if (raw && /^\d{1,18}$/.test(raw.trim())) return Number(raw.trim());
  }
  return null;
}

function frame(event: ChannelStreamEvent): string {
  const id = event.event_id === null ? '' : `id: ${event.event_id}\n`;
  return `${id}event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

function toWire(row: ChannelEventRow): ChannelStreamEvent {
  return {
    event_id: Number(row.eventId),
    space_id: row.spaceId,
    at: iso(row.createdAt)!,
    type: row.type,
    payload: row.payload,
  } as ChannelStreamEvent;
}

/** Where the stream starts, and whether the client must resync first. */
async function startCursor(projectId: string, requested: number | null): Promise<{ cursor: number; resync: string | null }> {
  const latest = await latestChannelEventId(projectId);
  if (requested === null) return { cursor: latest, resync: null };
  if (requested > latest) return { cursor: latest, resync: 'cursor_ahead' };
  const oldest = await oldestChannelEventId(projectId);
  if (oldest !== null && requested < oldest - 1) return { cursor: latest, resync: 'cursor_expired' };
  return { cursor: requested, resync: null };
}

export function openChannelStream(actor: ChannelActor, requested: number | null, signal: AbortSignal): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let closed = false;
  const cleanups: (() => void)[] = [];
  let wake: (() => void) | null = null;
  let pending = false;
  let visible: Set<string> = new Set();
  let visibleAt = 0;
  let visibleStale = true;

  const nudge = () => {
    pending = true;
    wake?.();
  };

  async function refreshVisible(force = false): Promise<void> {
    if (!force && !visibleStale && Date.now() - visibleAt < VISIBLE_TTL_MS) return;
    visible = new Set((await listVisibleSpaces(actor)).map((space) => space.spaceId));
    visibleAt = Date.now();
    visibleStale = false;
  }

  function mayReceive(row: ChannelEventRow): boolean {
    if (row.userId && row.userId !== actor.userId) return false;
    if (row.spaceId && !visible.has(row.spaceId)) return false;
    return true;
  }

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (text: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          close();
        }
      };
      const close = () => {
        if (closed) return;
        closed = true;
        for (const cleanup of cleanups) cleanup();
        wake?.();
        try {
          controller.close();
        } catch {
          // Already closed by the client.
        }
      };
      signal.addEventListener('abort', close, { once: true });
      cleanups.push(onChannelEventsNotify((projectId) => projectId === actor.projectId && nudge()));
      cleanups.push(
        onTyping((typing) => {
          if (typing.projectId !== actor.projectId || typing.userId === actor.userId || !visible.has(typing.spaceId)) return;
          send(
            frame({
              event_id: null,
              space_id: typing.spaceId,
              at: typing.at,
              type: 'typing',
              payload: { user_id: typing.userId, thread_root_id: typing.threadRootId },
            }),
          );
        }),
      );
      const ping = setInterval(
        () => send(frame({ event_id: null, space_id: null, at: new Date().toISOString(), type: 'heartbeat', payload: {} })),
        PING_MS,
      );
      cleanups.push(() => clearInterval(ping));

      let cursor: number;
      try {
        await refreshVisible(true);
        const start = await startCursor(actor.projectId, requested);
        cursor = start.cursor;
        const at = new Date().toISOString();
        if (start.resync) {
          send(frame({ event_id: null, space_id: null, at, type: 'resync', payload: { reason: start.resync, cursor } }));
        }
        send(frame({ event_id: null, space_id: null, at, type: 'ready', payload: { cursor } }));
      } catch {
        close();
        return;
      }

      void (async () => {
        while (!closed) {
          try {
            await refreshVisible();
            let rows = await readChannelEvents(actor.projectId, cursor, BATCH);
            while (rows.length > 0 && !closed) {
              // A space this person was just given (a new person DM, a private channel they joined): read access again once.
              const unknownSpace = rows.some((row) => row.spaceId && !visible.has(row.spaceId)) && Date.now() - visibleAt > UNKNOWN_SPACE_REFRESH_MS;
              if (unknownSpace || rows.some((row) => row.type === 'space.updated')) await refreshVisible(true);
              for (const row of rows) {
                cursor = Number(row.eventId);
                if (mayReceive(row)) send(frame(toWire(row)));
              }
              rows = rows.length === BATCH ? await readChannelEvents(actor.projectId, cursor, BATCH) : [];
            }
          } catch {
            // A failed read retries on the next wake; the cursor did not move past unsent rows.
          }
          if (closed) break;
          if (pending) {
            pending = false;
            continue;
          }
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, isPgBroadcastListening() ? POLL_LISTENING_MS : POLL_FALLBACK_MS);
            wake = () => {
              clearTimeout(timer);
              resolve();
            };
          });
          wake = null;
          pending = false;
        }
      })();
    },
    cancel() {
      closed = true;
      for (const cleanup of cleanups) cleanup();
      wake?.();
    },
  });
}
