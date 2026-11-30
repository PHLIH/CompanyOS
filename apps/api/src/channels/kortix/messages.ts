/**
 * Channel messages (Channels v2): post, edit, delete, the channel page and a
 * thread.
 *
 * A post takes the space row's lock (`project_spaces.last_seq`), so posts in
 * one space are serialized and `seq` is strictly increasing. Under that lock a
 * repeated `client_id` returns the stored message (an idempotent retry). A
 * thread reply also updates its root's summary (`reply_count`,
 * `last_reply_at`, the first three reply authors) and emits `thread.updated`.
 * Every write emits its events in the same transaction (`events.ts`).
 */
import { CHANNEL_LIMITS, type ChannelAttachment, type ChannelMessage, type ChannelMessagePage, type ChannelReplyParticipant, type ChannelThread } from '@kortix/api-contract';
import { channelMessageReactions, channelMessages, projectSpaces } from '@kortix/db';
import { and, asc, desc, eq, gt, isNull, lt, or, sql, type SQL } from 'drizzle-orm';
import { db } from '../../shared/db';
import { loadReadableSpace } from './access';
import { emitChannelEvents, type ChannelEventInput } from './events';
import { EMPTY_MENTIONS, parseMentions } from './mentions';
import { reactionSummaries } from './reactions';
import { writeReadState } from './read-state';
import { iso, serializeMessage } from './serialize';
import { ChannelError, messageNotFound, spaceNotFound, type ChannelActor, type ChannelMessageRow, type SpaceRow, type Tx } from './types';

export type MessageAuthor =
  | { kind: 'person'; userId: string }
  | { kind: 'agent'; agentName: string; sessionId: string | null }
  | { kind: 'system' };

export interface PostMessageInput {
  space: SpaceRow;
  author: MessageAuthor;
  text: string;
  threadRootId?: string | null;
  alsoInChannel?: boolean;
  attachments?: ChannelAttachment[];
  clientId?: string | null;
  /** The message an agent post answers. */
  requestMessageId?: string | null;
}

export interface PostMessageResult {
  message: ChannelMessage;
  created: boolean;
}

function sameAuthor(row: ChannelMessageRow, author: MessageAuthor): boolean {
  if (author.kind === 'person') return row.authorKind === 'person' && row.authorUserId === author.userId;
  if (author.kind === 'agent') return row.authorKind === 'agent' && row.authorAgentName === author.agentName;
  return row.authorKind === 'system';
}

function participantOf(author: MessageAuthor): ChannelReplyParticipant | null {
  if (author.kind === 'person') return { kind: 'person', id: author.userId };
  if (author.kind === 'agent') return { kind: 'agent', id: author.agentName };
  return null;
}

function validateText(text: string, attachments: readonly ChannelAttachment[]): string {
  const trimmed = text.replace(/\s+$/u, '');
  if (trimmed.length === 0 && attachments.length === 0) throw new ChannelError(422, 'channel_invalid', 'A message needs text or an attachment.');
  if (trimmed.length > CHANNEL_LIMITS.text_chars) throw new ChannelError(422, 'channel_invalid', `A message has at most ${CHANNEL_LIMITS.text_chars} characters.`);
  return trimmed;
}

/**
 * Store a message and emit its events. The caller checked that the author may
 * write in `space`. Idempotent on `clientId`: a repeat by the same author
 * returns the stored message with `created: false`; the id of someone else's
 * message answers 409 `client_id_conflict`.
 */
export async function postMessage(input: PostMessageInput): Promise<PostMessageResult> {
  const attachments = input.attachments ?? [];
  const text = validateText(input.text, attachments);
  if (input.space.archivedAt) throw new ChannelError(409, 'space_archived', 'This channel is archived. Unarchive it to post.');
  const mentions = parseMentions(text);
  return db.transaction(async (tx) => {
    // The space row's lock serializes this space's posts: `seq` and the client-id check.
    const [locked] = await tx
      .select({ lastSeq: projectSpaces.lastSeq })
      .from(projectSpaces)
      .where(eq(projectSpaces.spaceId, input.space.spaceId))
      .for('update');
    if (!locked) throw spaceNotFound();
    if (input.clientId) {
      const [existing] = await tx
        .select()
        .from(channelMessages)
        .where(and(eq(channelMessages.spaceId, input.space.spaceId), eq(channelMessages.clientId, input.clientId)))
        .limit(1);
      if (existing) {
        if (!sameAuthor(existing, input.author)) throw new ChannelError(409, 'client_id_conflict', 'Another message already uses this client_id.');
        const reactions = (await reactionSummaries([existing.messageId], tx)).get(existing.messageId) ?? [];
        return { message: serializeMessage(existing, reactions), created: false };
      }
    }
    let root: ChannelMessageRow | null = null;
    if (input.threadRootId) {
      [root] = (await tx
        .select()
        .from(channelMessages)
        .where(and(eq(channelMessages.messageId, input.threadRootId), eq(channelMessages.spaceId, input.space.spaceId)))
        .limit(1)) as [ChannelMessageRow?] as [ChannelMessageRow];
      if (!root) throw messageNotFound();
      if (root.threadRootId) throw new ChannelError(422, 'channel_invalid', 'Reply to the thread root, not to a reply.');
    }
    const seq = Number(locked.lastSeq) + 1;
    await tx.update(projectSpaces).set({ lastSeq: seq }).where(eq(projectSpaces.spaceId, input.space.spaceId));
    const author = input.author;
    const [row] = await tx
      .insert(channelMessages)
      .values({
        accountId: input.space.accountId,
        projectId: input.space.projectId,
        spaceId: input.space.spaceId,
        seq,
        threadRootId: root?.messageId ?? null,
        authorKind: author.kind,
        authorUserId: author.kind === 'person' ? author.userId : null,
        authorAgentName: author.kind === 'agent' ? author.agentName : null,
        sessionId: author.kind === 'agent' ? author.sessionId : null,
        requestMessageId: input.requestMessageId ?? null,
        text,
        mentions,
        attachments,
        alsoInChannel: root ? input.alsoInChannel === true : false,
        clientId: input.clientId ?? null,
      })
      .returning();
    const message = row!;
    const events: ChannelEventInput[] = [
      { projectId: message.projectId, spaceId: message.spaceId, type: 'message.created', payload: { message: serializeMessage(message) } },
    ];
    if (root) {
      const participant = participantOf(author);
      const participants = [...(root.replyParticipants as ChannelReplyParticipant[])];
      if (participant && participants.length < CHANNEL_LIMITS.reply_participants && !participants.some((p) => p.kind === participant.kind && p.id === participant.id)) {
        participants.push(participant);
      }
      const [updated] = await tx
        .update(channelMessages)
        .set({ replyCount: sql`${channelMessages.replyCount} + 1`, lastReplyAt: message.createdAt, replyParticipants: participants })
        .where(eq(channelMessages.messageId, root.messageId))
        .returning();
      events.push(threadUpdatedEvent(updated!));
    }
    if (author.kind === 'person') {
      const state = await writeReadState(tx, {
        projectId: message.projectId,
        spaceId: message.spaceId,
        userId: author.userId,
        threadRootId: root?.messageId ?? null,
        seq,
        mode: 'forward',
      });
      events.push({ projectId: message.projectId, spaceId: message.spaceId, userId: author.userId, type: 'read.updated', payload: { read_state: state } });
    }
    await emitChannelEvents(tx, events);
    return { message: serializeMessage(message), created: true };
  });
}

function threadUpdatedEvent(root: ChannelMessageRow): ChannelEventInput {
  return {
    projectId: root.projectId,
    spaceId: root.spaceId,
    type: 'thread.updated',
    payload: {
      thread: {
        message_id: root.messageId,
        space_id: root.spaceId,
        reply_count: root.replyCount,
        last_reply_at: iso(root.lastReplyAt),
        reply_participants: root.replyParticipants,
      },
    },
  };
}

async function loadMessageForAuthor(tx: Tx, projectId: string, messageId: string, author: MessageAuthor): Promise<ChannelMessageRow> {
  const [row] = await tx
    .select()
    .from(channelMessages)
    .where(and(eq(channelMessages.messageId, messageId), eq(channelMessages.projectId, projectId)))
    .for('update')
    .limit(1);
  if (!row || row.deletedAt) throw messageNotFound();
  if (!sameAuthor(row, author)) throw new ChannelError(403, 'not_author', 'Only the author edits or deletes a message.');
  return row;
}

/** The author replaces the text. Emits `message.updated`. */
export async function editMessage(projectId: string, messageId: string, author: MessageAuthor, text: string): Promise<ChannelMessage> {
  return db.transaction(async (tx) => {
    const row = await loadMessageForAuthor(tx, projectId, messageId, author);
    const next = validateText(text, row.attachments);
    const [updated] = await tx
      .update(channelMessages)
      .set({ text: next, mentions: parseMentions(next), editedAt: sql`now()` })
      .where(eq(channelMessages.messageId, messageId))
      .returning();
    const reactions = (await reactionSummaries([messageId], tx)).get(messageId) ?? [];
    const message = serializeMessage(updated!, reactions);
    await emitChannelEvents(tx, [{ projectId, spaceId: updated!.spaceId, type: 'message.updated', payload: { message } }]);
    return message;
  });
}

/**
 * The author deletes a message: its text, attachments, mentions and reactions
 * go; the row stays as a tombstone so a thread under it keeps its place. A
 * reply's root loses one reply. Emits `message.deleted` (and `thread.updated`).
 */
export async function deleteMessage(projectId: string, messageId: string, author: MessageAuthor): Promise<void> {
  await db.transaction(async (tx) => {
    const row = await loadMessageForAuthor(tx, projectId, messageId, author);
    await tx
      .update(channelMessages)
      .set({ text: '', attachments: [], mentions: EMPTY_MENTIONS, deletedAt: sql`now()` })
      .where(eq(channelMessages.messageId, messageId));
    await tx.delete(channelMessageReactions).where(eq(channelMessageReactions.messageId, messageId));
    const events: ChannelEventInput[] = [
      {
        projectId,
        spaceId: row.spaceId,
        type: 'message.deleted',
        payload: { message_id: messageId, thread_root_id: row.threadRootId, seq: Number(row.seq) },
      },
    ];
    if (row.threadRootId) {
      const [updated] = await tx
        .update(channelMessages)
        .set({
          replyCount: sql`greatest(${channelMessages.replyCount} - 1, 0)`,
          lastReplyAt: sql`(select max(m.created_at) from kortix.channel_messages m where m.thread_root_id = ${row.threadRootId}::uuid and m.deleted_at is null)`,
        })
        .where(eq(channelMessages.messageId, row.threadRootId))
        .returning();
      if (updated) events.push(threadUpdatedEvent(updated));
    }
    await emitChannelEvents(tx, events);
  });
}

/** Messages with their reactions. */
export async function withReactions(rows: readonly ChannelMessageRow[]): Promise<ChannelMessage[]> {
  const reactions = await reactionSummaries(rows.map((row) => row.messageId));
  return rows.map((row) => serializeMessage(row, reactions.get(row.messageId) ?? []));
}

/** What the channel shows: top-level messages and `also_in_channel` replies; a deleted one only while it holds replies. */
function inChannel(): SQL {
  return and(
    or(isNull(channelMessages.threadRootId), eq(channelMessages.alsoInChannel, true)),
    or(isNull(channelMessages.deletedAt), gt(channelMessages.replyCount, 0)),
  )!;
}

function clampLimit(limit: number | undefined): number {
  if (!limit || !Number.isFinite(limit)) return CHANNEL_LIMITS.page_default;
  return Math.max(1, Math.min(CHANNEL_LIMITS.page_messages, Math.floor(limit)));
}

/** `GET /spaces/:spaceId/messages`: see `ChannelMessagePageSchema`. */
export async function listMessages(
  actor: ChannelActor,
  spaceId: string,
  opts: { beforeSeq?: number; afterSeq?: number; limit?: number },
): Promise<ChannelMessagePage> {
  const space = await loadReadableSpace(actor, spaceId);
  const limit = clampLimit(opts.limit);
  const base = and(eq(channelMessages.spaceId, space.spaceId), inChannel());
  let rows: ChannelMessageRow[];
  let hasMoreBefore = false;
  let hasMoreAfter = false;
  if (opts.afterSeq !== undefined) {
    const found = await db
      .select()
      .from(channelMessages)
      .where(and(base, gt(channelMessages.seq, opts.afterSeq)))
      .orderBy(asc(channelMessages.seq))
      .limit(limit + 1);
    hasMoreAfter = found.length > limit;
    rows = found.slice(0, limit);
    hasMoreBefore = await existsInChannel(space.spaceId, lt(channelMessages.seq, rows[0]?.seq ?? opts.afterSeq + 1));
  } else {
    const found = await db
      .select()
      .from(channelMessages)
      .where(opts.beforeSeq !== undefined ? and(base, lt(channelMessages.seq, opts.beforeSeq)) : base)
      .orderBy(desc(channelMessages.seq))
      .limit(limit + 1);
    hasMoreBefore = found.length > limit;
    rows = found.slice(0, limit).reverse();
    if (opts.beforeSeq !== undefined) {
      hasMoreAfter = await existsInChannel(space.spaceId, gt(channelMessages.seq, rows.at(-1)?.seq ?? opts.beforeSeq - 1));
    }
  }
  return { messages: await withReactions(rows), has_more_before: hasMoreBefore, has_more_after: hasMoreAfter, last_seq: Number(space.lastSeq) };
}

async function existsInChannel(spaceId: string, where: SQL): Promise<boolean> {
  const [row] = await db
    .select({ id: channelMessages.messageId })
    .from(channelMessages)
    .where(and(eq(channelMessages.spaceId, spaceId), inChannel(), where))
    .limit(1);
  return !!row;
}

/** `GET /spaces/:spaceId/messages/:messageId/thread`: the root and its live replies, oldest first. */
export async function readThread(actor: ChannelActor, spaceId: string, messageId: string): Promise<ChannelThread> {
  const space = await loadReadableSpace(actor, spaceId);
  const [root] = await db
    .select()
    .from(channelMessages)
    .where(and(eq(channelMessages.messageId, messageId), eq(channelMessages.spaceId, space.spaceId), isNull(channelMessages.threadRootId)))
    .limit(1);
  if (!root) throw messageNotFound();
  const replies = await db
    .select()
    .from(channelMessages)
    .where(and(eq(channelMessages.threadRootId, root.messageId), isNull(channelMessages.deletedAt)))
    .orderBy(asc(channelMessages.seq))
    .limit(CHANNEL_LIMITS.thread_replies + 1);
  const page = replies.slice(0, CHANNEL_LIMITS.thread_replies);
  const [rootMessage, ...replyMessages] = await withReactions([root, ...page]);
  return { root: rootMessage!, replies: replyMessages, has_more: replies.length > CHANNEL_LIMITS.thread_replies };
}

/** A message of the workspace the caller may read, with its space. */
export async function loadReadableMessage(actor: ChannelActor, messageId: string): Promise<{ row: ChannelMessageRow; space: SpaceRow }> {
  const [row] = await db
    .select()
    .from(channelMessages)
    .where(and(eq(channelMessages.messageId, messageId), eq(channelMessages.projectId, actor.projectId)))
    .limit(1);
  if (!row) throw messageNotFound();
  try {
    return { row, space: await loadReadableSpace(actor, row.spaceId) };
  } catch {
    throw messageNotFound();
  }
}
