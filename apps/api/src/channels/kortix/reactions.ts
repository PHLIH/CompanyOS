/**
 * Emoji reactions on channel messages (Channels v2). One row per message,
 * emoji and actor (a person `user:<uuid>` or an agent `agent:<name>`). A
 * second add is a no-op; a remove of a missing one is a no-op.
 */
import type { ChannelReaction } from '@kortix/api-contract';
import { channelMessageReactions, channelMessages } from '@kortix/db';
import { and, asc, eq, inArray } from 'drizzle-orm';
import { db } from '../../shared/db';
import { loadReadableSpace } from './access';
import { emitChannelEvents } from './events';
import { ChannelError, messageNotFound, type ChannelActor, type Tx } from './types';

/** One emoji: 1–64 characters, no whitespace, no `<` or `>` (never a mention token). */
export function isChannelEmoji(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= 64 && !/[\s<>]/.test(value);
}

/** The reactions of `messageIds`, by message: one group per emoji, in order of the first reaction. */
export async function reactionSummaries(messageIds: readonly string[], tx: Tx | typeof db = db): Promise<Map<string, ChannelReaction[]>> {
  const out = new Map<string, ChannelReaction[]>();
  if (messageIds.length === 0) return out;
  const rows = await tx
    .select({
      messageId: channelMessageReactions.messageId,
      emoji: channelMessageReactions.emoji,
      userId: channelMessageReactions.userId,
      agentName: channelMessageReactions.agentName,
    })
    .from(channelMessageReactions)
    .where(inArray(channelMessageReactions.messageId, [...new Set(messageIds)]))
    .orderBy(asc(channelMessageReactions.createdAt), asc(channelMessageReactions.reactionId));
  for (const row of rows) {
    const groups = out.get(row.messageId) ?? [];
    let group = groups.find((g) => g.emoji === row.emoji);
    if (!group) {
      group = { emoji: row.emoji, count: 0, user_ids: [], agent_names: [] };
      groups.push(group);
    }
    group.count += 1;
    if (row.userId) group.user_ids.push(row.userId);
    if (row.agentName) group.agent_names.push(row.agentName);
    out.set(row.messageId, groups);
  }
  return out;
}

export type ReactionActor = { kind: 'person'; userId: string } | { kind: 'agent'; agentName: string };

function actorKey(actor: ReactionActor): string {
  return actor.kind === 'person' ? `user:${actor.userId}` : `agent:${actor.agentName}`;
}

/**
 * Add or remove one reaction, as a person or an agent, and emit
 * `reaction.added` / `reaction.removed` with the message's reactions after it.
 * The caller checked the space access. A deleted message takes no reaction.
 */
export async function setReaction(input: {
  projectId: string;
  messageId: string;
  emoji: string;
  actor: ReactionActor;
  add: boolean;
}): Promise<{ messageId: string; spaceId: string; reactions: ChannelReaction[]; changed: boolean }> {
  return db.transaction(async (tx) => {
    const [message] = await tx
      .select({ spaceId: channelMessages.spaceId, deletedAt: channelMessages.deletedAt })
      .from(channelMessages)
      .where(and(eq(channelMessages.messageId, input.messageId), eq(channelMessages.projectId, input.projectId)))
      .limit(1);
    if (!message) throw messageNotFound();
    if (message.deletedAt && input.add) throw new ChannelError(409, 'message_deleted', 'A deleted message takes no reaction.');
    const key = actorKey(input.actor);
    let changed: boolean;
    if (input.add) {
      const inserted = await tx
        .insert(channelMessageReactions)
        .values({
          projectId: input.projectId,
          messageId: input.messageId,
          emoji: input.emoji,
          actorKey: key,
          userId: input.actor.kind === 'person' ? input.actor.userId : null,
          agentName: input.actor.kind === 'agent' ? input.actor.agentName : null,
        })
        .onConflictDoNothing()
        .returning({ id: channelMessageReactions.reactionId });
      changed = inserted.length > 0;
    } else {
      const deleted = await tx
        .delete(channelMessageReactions)
        .where(
          and(
            eq(channelMessageReactions.messageId, input.messageId),
            eq(channelMessageReactions.emoji, input.emoji),
            eq(channelMessageReactions.actorKey, key),
          ),
        )
        .returning({ id: channelMessageReactions.reactionId });
      changed = deleted.length > 0;
    }
    const reactions = (await reactionSummaries([input.messageId], tx)).get(input.messageId) ?? [];
    if (changed) {
      await emitChannelEvents(tx, [
        {
          projectId: input.projectId,
          spaceId: message.spaceId,
          type: input.add ? 'reaction.added' : 'reaction.removed',
          payload: {
            message_id: input.messageId,
            emoji: input.emoji,
            user_id: input.actor.kind === 'person' ? input.actor.userId : null,
            agent_name: input.actor.kind === 'agent' ? input.actor.agentName : null,
            reactions,
          },
        },
      ]);
    }
    return { messageId: input.messageId, spaceId: message.spaceId, reactions, changed };
  });
}

/** A person reacts (`add`) or takes a reaction back, on a message of a space they may read. */
export async function personReaction(actor: ChannelActor, messageId: string, emoji: string, add: boolean) {
  const [message] = await db
    .select({ spaceId: channelMessages.spaceId })
    .from(channelMessages)
    .where(and(eq(channelMessages.messageId, messageId), eq(channelMessages.projectId, actor.projectId)))
    .limit(1);
  if (!message) throw messageNotFound();
  try {
    await loadReadableSpace(actor, message.spaceId);
  } catch {
    throw messageNotFound();
  }
  return setReaction({ projectId: actor.projectId, messageId, emoji, actor: { kind: 'person', userId: actor.userId }, add });
}
