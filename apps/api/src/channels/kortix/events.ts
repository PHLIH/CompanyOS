/**
 * The channel event outbox (`kortix.channel_events`). A writer inserts its
 * events in the transaction of the change and sends
 * `pg_notify('kortix_channel_events', project_id)`, which Postgres delivers at
 * commit. Every open `GET /channels/stream` of the project then reads the rows
 * after its cursor (`stream.ts`). A worker job deletes rows older than 24 h
 * (`gcChannelEvents`).
 */
import type { ChannelStreamEventType } from '@kortix/api-contract';
import { channelEvents } from '@kortix/db';
import { and, asc, eq, gt, lt, max, sql } from 'drizzle-orm';
import { db } from '../../shared/db';
import { CHANNEL_EVENTS_CHANNEL } from '../../shared/pg-broadcast';
import type { Tx } from './types';

/** How long the outbox keeps an event: a cursor older than this gets `resync`. */
export const CHANNEL_EVENTS_RETENTION_MS = 24 * 60 * 60 * 1000;

export type StoredChannelEventType = Exclude<ChannelStreamEventType, 'typing' | 'resync' | 'ready' | 'heartbeat'>;

export interface ChannelEventInput {
  projectId: string;
  spaceId: string | null;
  /** Set: only this person receives it (their read state). */
  userId?: string | null;
  type: StoredChannelEventType;
  payload: Record<string, unknown>;
}

/** Insert `events` and wake every replica's streams of their projects at commit. */
export async function emitChannelEvents(tx: Tx, events: readonly ChannelEventInput[]): Promise<void> {
  if (events.length === 0) return;
  await tx.insert(channelEvents).values(
    events.map((event) => ({
      projectId: event.projectId,
      spaceId: event.spaceId,
      userId: event.userId ?? null,
      type: event.type,
      payload: event.payload,
    })),
  );
  for (const projectId of new Set(events.map((event) => event.projectId))) {
    await tx.execute(sql`select pg_notify(${CHANNEL_EVENTS_CHANNEL}, ${projectId})`);
  }
}

/** Outside a transaction: one transaction that emits `events`. */
export async function emitChannelEventsNow(events: readonly ChannelEventInput[]): Promise<void> {
  if (events.length === 0) return;
  await db.transaction((tx) => emitChannelEvents(tx, events));
}

export type ChannelEventRow = typeof channelEvents.$inferSelect;

/** The project's events after `cursor`, oldest first. */
export async function readChannelEvents(projectId: string, cursor: number, limit: number): Promise<ChannelEventRow[]> {
  return db
    .select()
    .from(channelEvents)
    .where(and(eq(channelEvents.projectId, projectId), gt(channelEvents.eventId, cursor)))
    .orderBy(asc(channelEvents.eventId))
    .limit(limit);
}

/** The project's newest event id; 0 when it has none. */
export async function latestChannelEventId(projectId: string): Promise<number> {
  const [row] = await db.select({ id: max(channelEvents.eventId) }).from(channelEvents).where(eq(channelEvents.projectId, projectId));
  return Number(row?.id ?? 0);
}

/** The project's oldest kept event id; null when it has none. */
export async function oldestChannelEventId(projectId: string): Promise<number | null> {
  const [row] = await db
    .select({ id: channelEvents.eventId })
    .from(channelEvents)
    .where(eq(channelEvents.projectId, projectId))
    .orderBy(asc(channelEvents.eventId))
    .limit(1);
  return row ? Number(row.id) : null;
}

/** Delete events older than the retention, 5,000 rows per statement. Returns the rows deleted. */
export async function gcChannelEvents(now: Date = new Date()): Promise<number> {
  const before = new Date(now.getTime() - CHANNEL_EVENTS_RETENTION_MS).toISOString();
  let total = 0;
  for (let round = 0; round < 100; round += 1) {
    const deleted = await db
      .delete(channelEvents)
      .where(
        sql`${channelEvents.eventId} in (select ${channelEvents.eventId} from ${channelEvents} where ${lt(channelEvents.createdAt, before)} limit 5000)`,
      )
      .returning({ id: channelEvents.eventId });
    total += deleted.length;
    if (deleted.length < 5000) break;
  }
  return total;
}
