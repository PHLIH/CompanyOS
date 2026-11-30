'use client';

/**
 * The one bridge between the channel views and `@kortix/sdk/react`: every
 * read and write a channel surface makes goes through a hook here, which maps
 * the SDK's wire types to the view models of `model/types.ts`.
 */
import type { AgentRunView, ChannelAuthor, ConversationSummary, MessageView, TypingView } from './model/types';

export interface SidebarConversation extends ConversationSummary {
  /** An agent row: the agent's name. */
  agentName?: string | null;
  paused?: boolean;
  /** A person DM: the other people, for its avatar. */
  people: ChannelAuthor[];
  /** The newest seq: "Mark as read" moves the read position here. */
  lastSeq: number;
}

export interface SidebarData {
  agents: SidebarConversation[];
  channels: SidebarConversation[];
  directs: SidebarConversation[];
  inboxUnread: number;
  /** Row menu: read, unread and mute a conversation. */
  markRead: (row: SidebarConversation) => void;
  setMuted: (row: SidebarConversation, muted: boolean) => void;
  ready: boolean;
  error: unknown;
  retry: () => void;
}

export interface SendInput {
  text: string;
  attachments?: { name: string; url?: string | null; mime?: string | null; size?: number | null }[];
  threadRootId?: string | null;
  alsoInChannel?: boolean;
}

export interface ConversationState {
  messages: MessageView[];
  isLoading: boolean;
  error: unknown;
  retry: () => void;
  hasOlder: boolean;
  loadingOlder: boolean;
  loadOlder: () => void;
  /** The read position when the conversation first loaded on this visit: the "New" line. */
  lastReadSeq: number | null;
  runs: AgentRunView[];
  typing: TypingView[];
  /** Thread roots with replies the viewer has not read. */
  unreadThreads: ReadonlySet<string>;
  /** A person DM: its people, the viewer included. Empty otherwise. */
  participants: string[];
  send: (input: SendInput) => Promise<MessageView | void>;
  retrySend: (message: MessageView) => void;
  edit: (messageId: string, text: string) => Promise<void>;
  remove: (messageId: string) => Promise<void>;
  react: (message: MessageView, emoji: string, add: boolean) => void;
  markRead: (seq: number, threadRootId?: string | null) => void;
  markUnread: (message: MessageView) => void;
  markAllRead: () => void;
  typingPing: (threadRootId: string | null) => void;
  stopRun?: (run: AgentRunView) => void;
  retryRun?: (run: AgentRunView) => void;
}

export interface ThreadState {
  root: MessageView | null;
  replies: MessageView[];
  isLoading: boolean;
  error: unknown;
  retry: () => void;
  lastReadSeq: number | null;
}

export type InboxTab = 'all' | 'threads' | 'mentions' | 'dms' | 'reactions';

export interface InboxEntry {
  key: string;
  kind: 'mention' | 'thread_reply' | 'dm' | 'reaction';
  spaceId: string;
  message: MessageView;
  unread: boolean;
  at: string;
  /** "#general", an agent, or "Ana, Bo". */
  place: string;
  href: string;
  reactionEmoji?: string | null;
  reactionBy?: ChannelAuthor | null;
}

export interface InboxState {
  entries: InboxEntry[];
  isLoading: boolean;
  error: unknown;
  retry: () => void;
  markRead: (entry: InboxEntry) => void;
  markAllRead: () => void;
}

export * from './channels-data.hooks';
