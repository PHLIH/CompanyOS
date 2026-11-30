/** Rows of the channel tables as the wire shapes of `@kortix/api-contract` (`channels.ts`). */
import type { ChannelAgentRun, ChannelMessage, ChannelReaction, ChannelReplyParticipant } from '@kortix/api-contract';
import type { ChannelAgentRunRow, ChannelMessageRow } from './types';

/** A Postgres timestamp string (`mode: 'string'`) or Date as ISO 8601. */
export function iso(value: string | Date | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString();
}

export function serializeMessage(row: ChannelMessageRow, reactions: ChannelReaction[] = []): ChannelMessage {
  return {
    message_id: row.messageId,
    space_id: row.spaceId,
    seq: Number(row.seq),
    thread_root_id: row.threadRootId,
    author_kind: row.authorKind,
    author_user_id: row.authorUserId,
    author_agent_name: row.authorAgentName,
    session_id: row.sessionId,
    request_message_id: row.requestMessageId,
    text: row.text,
    mentions: row.mentions,
    attachments: row.attachments,
    also_in_channel: row.alsoInChannel,
    reply_count: row.replyCount,
    last_reply_at: iso(row.lastReplyAt),
    reply_participants: row.replyParticipants as ChannelReplyParticipant[],
    reactions,
    client_id: row.clientId,
    edited_at: iso(row.editedAt),
    deleted_at: iso(row.deletedAt),
    created_at: iso(row.createdAt)!,
  };
}

export function serializeAgentRun(row: ChannelAgentRunRow): ChannelAgentRun {
  return {
    run_id: row.runId,
    space_id: row.spaceId,
    thread_root_id: row.threadRootId,
    agent_name: row.agentName,
    session_id: row.sessionId,
    trigger_message_id: row.triggerMessageId,
    state: row.state,
    step: row.step,
    error: row.error,
    started_at: iso(row.startedAt),
    ended_at: iso(row.endedAt),
    created_at: iso(row.createdAt)!,
    updated_at: iso(row.updatedAt)!,
  };
}
