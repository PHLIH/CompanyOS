/**
 * Read state (Channels v2): a person's `last_read_seq` per space (with
 * `muted`) and per thread. A plain read only moves the position forward;
 * "Mark unread" moves it back to just before one message.
 */
import type { ChannelReadInput, ChannelReadState } from '@kortix/api-contract';
import { channelMessages } from '@kortix/db';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { db } from '../../shared/db';
import { listVisibleSpaces, loadReadableSpace } from './access';
import { emitChannelEvents } from './events';
import { followedThreadsSql } from './follow';
import { ChannelError, messageNotFound, type ChannelActor, type Tx } from './types';

interface ReadRow {
  space_id: string;
  thread_root_id: string | null;
  last_read_seq: string | number;
  muted: boolean;
}

function readStateOf(row: ReadRow): ChannelReadState {
  return { space_id: row.space_id, thread_root_id: row.thread_root_id, last_read_seq: Number(row.last_read_seq), muted: row.muted };
}

function rowsOf<T>(result: unknown): T[] {
  return ((result as { rows?: T[] }).rows ?? (result as T[])) as T[];
}

/**
 * Write one read position in `tx`. `mode: 'forward'` keeps the greater of
 * the stored and the new seq; `'set'` stores it as given. `muted` changes the
 * space row only. Returns the stored state.
 */
export async function writeReadState(
  tx: Tx,
  input: {
    projectId: string;
    spaceId: string;
    userId: string;
    threadRootId: string | null;
    seq: number | null;
    mode: 'forward' | 'set';
    muted?: boolean;
  },
): Promise<ChannelReadState> {
  const seq = input.seq ?? 0;
  const seqUpdate =
    input.seq === null
      ? sql`kortix.channel_read_states.last_read_seq`
      : input.mode === 'set'
        ? sql`excluded.last_read_seq`
        : sql`greatest(kortix.channel_read_states.last_read_seq, excluded.last_read_seq)`;
  const mutedUpdate = input.muted === undefined ? sql`kortix.channel_read_states.muted` : sql`${input.muted}`;
  const conflict = input.threadRootId
    ? sql`(thread_root_id, user_id) where thread_root_id is not null`
    : sql`(space_id, user_id) where thread_root_id is null`;
  const result = await tx.execute(sql`
    insert into kortix.channel_read_states (project_id, space_id, user_id, thread_root_id, last_read_seq, muted)
    values (${input.projectId}, ${input.spaceId}, ${input.userId}, ${input.threadRootId}, ${seq}, ${input.muted ?? false})
    on conflict ${conflict}
    do update set last_read_seq = ${seqUpdate}, muted = ${mutedUpdate}, updated_at = now()
    returning space_id::text, thread_root_id::text, last_read_seq, muted`);
  const [row] = rowsOf<ReadRow>(result);
  return readStateOf(row!);
}

/** Write a read position and tell the person's other clients (`read.updated`, to them only). */
export async function writeReadStateWithEvent(tx: Tx, input: Parameters<typeof writeReadState>[1]): Promise<ChannelReadState> {
  const state = await writeReadState(tx, input);
  await emitChannelEvents(tx, [
    { projectId: input.projectId, spaceId: input.spaceId, userId: input.userId, type: 'read.updated', payload: { read_state: state } },
  ]);
  return state;
}

/** `POST /spaces/:spaceId/read`. No `seq`: read up to the space's (or thread's) newest message. */
export async function markRead(actor: ChannelActor, spaceId: string, input: ChannelReadInput): Promise<ChannelReadState> {
  const space = await loadReadableSpace(actor, spaceId);
  const threadRootId = input.thread_root_id ?? null;
  if (threadRootId) {
    const [root] = await db
      .select({ id: channelMessages.messageId })
      .from(channelMessages)
      .where(and(eq(channelMessages.messageId, threadRootId), eq(channelMessages.spaceId, space.spaceId), isNull(channelMessages.threadRootId)))
      .limit(1);
    if (!root) throw messageNotFound();
    if (input.muted !== undefined) throw new ChannelError(422, 'channel_invalid', 'Mute a channel, not a thread.');
  }
  if (input.mark_unread && input.seq === undefined) throw new ChannelError(422, 'channel_invalid', 'mark_unread needs the seq of the first unread message.');
  const seq = input.mark_unread ? Math.max(0, input.seq! - 1) : (input.seq ?? Number(space.lastSeq));
  const bounded = Math.min(seq, Number(space.lastSeq));
  return db.transaction((tx) =>
    writeReadStateWithEvent(tx, {
      projectId: actor.projectId,
      spaceId: space.spaceId,
      userId: actor.userId,
      threadRootId,
      seq: input.muted !== undefined && input.seq === undefined && !input.mark_unread ? null : bounded,
      mode: input.mark_unread ? 'set' : 'forward',
      muted: input.muted,
    }),
  );
}

/** `POST /channels/read-all`: every space the caller may read, up to its newest message. Returns how many spaces moved. */
export async function markAllRead(actor: ChannelActor): Promise<number> {
  const spaces = await listVisibleSpaces(actor);
  let moved = 0;
  await db.transaction(async (tx) => {
    for (const space of spaces) {
      if (Number(space.lastSeq) === 0) continue;
      await writeReadState(tx, {
        projectId: actor.projectId,
        spaceId: space.spaceId,
        userId: actor.userId,
        threadRootId: null,
        seq: Number(space.lastSeq),
        mode: 'forward',
      });
      moved += 1;
    }
    // The threads the person follows catch up too, to their newest reply.
    if (spaces.length > 0) {
      await tx.execute(sql`
        insert into kortix.channel_read_states (project_id, space_id, user_id, thread_root_id, last_read_seq)
        select ${actor.projectId}::uuid, f.space_id, ${actor.userId}::uuid, f.message_id, f.max_seq
          from (${followedThreadsSql(actor.userId, spaces.map((s) => s.spaceId))}) f
         where f.max_seq is not null
        on conflict (thread_root_id, user_id) where thread_root_id is not null
        do update set last_read_seq = greatest(kortix.channel_read_states.last_read_seq, excluded.last_read_seq), updated_at = now()`);
    }
    await emitChannelEvents(tx, [
      { projectId: actor.projectId, spaceId: null, userId: actor.userId, type: 'space.updated', payload: { reason: 'read_all' } },
    ]);
  });
  return moved;
}
