/**
 * The view models of Channels v2: what the channel UI draws. The SDK's wire
 * types map into these in `adapters.ts`, so every component and every pure
 * rule in `model/` reads one stable shape, and a fixture is a plain object.
 */

/** Who wrote a message or reacted: a person, an agent, or the platform. */
export type AuthorKind = 'person' | 'agent' | 'system';

export interface ChannelAuthor {
  kind: AuthorKind;
  /** A person's user id, an agent's name, or `system`. */
  id: string;
  /** The display name: a person's name, an agent's display name. */
  name: string;
  avatarUrl?: string | null;
}

export interface ReactionView {
  emoji: string;
  count: number;
  /** The viewer reacted with this emoji. */
  mine: boolean;
  /** Who reacted, the viewer first as "you" is the host's job. */
  names: string[];
}

export interface AttachmentView {
  name: string;
  url?: string | null;
  mime?: string | null;
  size?: number | null;
}

/** Local delivery of a message the viewer sent: absent once the server has it. */
export type DeliveryState = 'sending' | 'failed';

export interface MessageView {
  id: string;
  seq: number;
  spaceId: string;
  /** Null: a top-level message. */
  threadRootId: string | null;
  author: ChannelAuthor;
  /** Markdown with mention tokens (`<@user:ID>`, `<@agent:NAME>`, `<#space:ID>`). */
  text: string;
  createdAt: string;
  editedAt: string | null;
  reactions: ReactionView[];
  replyCount: number;
  lastReplyAt: string | null;
  /** Up to 3, newest last. */
  replyParticipants: ChannelAuthor[];
  /** A thread reply also shown in the channel. */
  alsoInChannel: boolean;
  /** The session an agent post came from ("View activity"). */
  sessionId: string | null;
  attachments: AttachmentView[];
  delivery?: DeliveryState;
  clientId?: string | null;
}

export type AgentRunState = 'queued' | 'working' | 'done' | 'failed' | 'stopped';

export interface AgentRunView {
  id: string;
  spaceId: string;
  agentName: string;
  /** The agent's display name. */
  agentLabel: string;
  state: AgentRunState;
  /** The current step label ("Reading README.md"); null shows dots only. */
  step: string | null;
  error: string | null;
  /** Null: the run answers a top-level message. */
  threadRootId: string | null;
  triggerMessageId: string | null;
  sessionId: string | null;
  startedAt: string;
  endedAt: string | null;
}

/** A person typing in a conversation (an event, not stored). */
export interface TypingView {
  userId: string;
  name: string;
  /** Null: the channel's composer. */
  threadRootId: string | null;
  /** When the event arrived, ms since epoch. */
  at: number;
}

/** What the sidebar knows about one conversation. */
export interface ConversationSummary {
  spaceId: string;
  kind: 'channel' | 'dm' | 'direct';
  /** Display name: `general`, an agent, or "Ana, Bo". */
  name: string;
  href: string;
  isPrivate: boolean;
  unread: number;
  mentions: number;
  muted: boolean;
  /** Runs of agents working here now: drives the elapsed timer. */
  working: AgentRunView[];
  lastActivityAt: string | null;
}
