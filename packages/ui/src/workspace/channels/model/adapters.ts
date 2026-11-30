/**
 * Wire → view. The channel API sends ids (`author_user_id`, `agent_names`);
 * the view needs names. A `Directory` resolves them from the workspace's
 * members and agents, so a rename shows everywhere at once.
 */
import type { AgentRunView, AuthorKind, ChannelAuthor, MessageView, ReactionView } from './types';

/** The fields of `ChannelMessage` (`@kortix/api-contract` channels.ts) the view reads. */
export interface WireMessage {
  message_id: string;
  space_id: string;
  seq: number;
  thread_root_id: string | null;
  author_kind: AuthorKind;
  author_user_id: string | null;
  author_agent_name: string | null;
  session_id: string | null;
  text: string;
  attachments: { name: string; url?: string; path?: string; mime?: string; size?: number }[];
  also_in_channel: boolean;
  reply_count: number;
  last_reply_at: string | null;
  reply_participants: { kind: 'person' | 'agent'; id: string }[];
  reactions: { emoji: string; count: number; user_ids: string[]; agent_names: string[] }[];
  client_id: string | null;
  edited_at: string | null;
  deleted_at: string | null;
  created_at: string;
}

/** The fields of `ChannelAgentRun` the view reads. */
export interface WireRun {
  run_id: string;
  space_id: string;
  thread_root_id: string | null;
  agent_name: string;
  session_id: string | null;
  trigger_message_id: string | null;
  state: AgentRunView['state'];
  step: string | null;
  error: string | null;
  started_at: string | null;
  created_at: string;
  ended_at: string | null;
}

export interface Directory {
  personName: (userId: string) => string | null;
  personAvatar: (userId: string) => string | null;
  agentName: (agentName: string) => string;
  viewerId: string | null;
}

export function authorOf(kind: AuthorKind, id: string, directory: Directory, fallbackPerson: string): ChannelAuthor {
  if (kind === 'agent') return { kind, id, name: directory.agentName(id) };
  if (kind === 'system') return { kind, id: 'system', name: 'Kortix' };
  return { kind, id, name: directory.personName(id) ?? fallbackPerson, avatarUrl: directory.personAvatar(id) };
}

function reactionView(reaction: WireMessage['reactions'][number], directory: Directory, fallbackPerson: string): ReactionView {
  const mine = !!directory.viewerId && reaction.user_ids.includes(directory.viewerId);
  const names = [
    ...reaction.user_ids.map((id) => directory.personName(id) ?? fallbackPerson),
    ...reaction.agent_names.map((name) => directory.agentName(name)),
  ];
  return { emoji: reaction.emoji, count: reaction.count, mine, names };
}

export function messageView(wire: WireMessage, directory: Directory, fallbackPerson: string): MessageView {
  const authorId = wire.author_kind === 'agent' ? (wire.author_agent_name ?? 'agent') : (wire.author_user_id ?? 'unknown');
  return {
    id: wire.message_id,
    seq: wire.seq,
    spaceId: wire.space_id,
    threadRootId: wire.thread_root_id,
    author: authorOf(wire.author_kind, authorId, directory, fallbackPerson),
    text: wire.text,
    createdAt: wire.created_at,
    editedAt: wire.edited_at,
    reactions: wire.reactions.filter((reaction) => reaction.count > 0).map((reaction) => reactionView(reaction, directory, fallbackPerson)),
    replyCount: wire.reply_count,
    lastReplyAt: wire.last_reply_at,
    replyParticipants: wire.reply_participants.map((participant) => authorOf(participant.kind, participant.id, directory, fallbackPerson)),
    alsoInChannel: wire.also_in_channel,
    sessionId: wire.session_id,
    attachments: wire.attachments.map((file) => ({ name: file.name, url: file.url ?? null, mime: file.mime ?? null, size: file.size ?? null })),
    clientId: wire.client_id,
  };
}

export function runView(wire: WireRun, directory: Directory): AgentRunView {
  return {
    id: wire.run_id,
    spaceId: wire.space_id,
    agentName: wire.agent_name,
    agentLabel: directory.agentName(wire.agent_name),
    state: wire.state,
    step: wire.step,
    error: wire.error,
    threadRootId: wire.thread_root_id,
    triggerMessageId: wire.trigger_message_id,
    sessionId: wire.session_id,
    startedAt: wire.started_at ?? wire.created_at,
    endedAt: wire.ended_at,
  };
}

/** Runs keyed by the message that started them and by their thread root, newest first. */
export function runsByTrigger(runs: readonly AgentRunView[]): Map<string, AgentRunView[]> {
  const out = new Map<string, AgentRunView[]>();
  for (const run of runs) {
    // A run shows on the message that started it and on the root of the thread it answers in.
    for (const key of new Set([run.triggerMessageId, run.threadRootId])) {
      if (!key) continue;
      const list = out.get(key) ?? [];
      list.push(run);
      out.set(key, list);
    }
  }
  for (const list of out.values()) list.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  return out;
}
