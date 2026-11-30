/**
 * Channels v2 (project flag `channels`): a channel stores its own messages and
 * is never a session (`/v1/workspaces/:workspaceId/…`, apps/api
 * `channels/kortix/routes.ts`).
 *
 * People and agents share channels, threads, agent DMs (`dm`) and person DMs
 * (`direct`). An agent works in its own session and posts back with
 * `kortix messages send`; these People routes act for the signed-in person.
 *
 * Mention tokens in `text`: `<@user:UUID>`, `<@agent:NAME>`, `<#space:UUID>`.
 * `seq` is strictly increasing per space (thread replies included). Live
 * changes arrive on {@link openChannelStream}.
 *
 * Errors are `ApiError`: `403 feature_disabled` (flag off), `404
 * space_not_found` / `message_not_found`, `403 not_author`, `409
 * client_id_conflict` / `space_archived`, `422 channel_invalid`.
 */

import { backendApi } from '../../http/api-client';
import { querySuffix } from '../../http/url';
import { unwrap } from './shared';

/** Who wrote a channel message. */
export type ChannelAuthorKind = 'person' | 'agent' | 'system';

/** The parsed mention tokens of a message. */
export interface ChannelMentions {
  users: string[];
  agents: string[];
  spaces: string[];
}

/** A file attached to a channel message: an https `url` or a Drive `path`. */
export interface ChannelAttachment {
  name: string;
  url?: string;
  path?: string;
  mime?: string;
  size?: number;
}

/** One emoji on a message, and who put it there. */
export interface ChannelReaction {
  emoji: string;
  count: number;
  user_ids: string[];
  agent_names: string[];
}

/** A reply author on a thread root. */
export interface ChannelReplyParticipant {
  kind: 'person' | 'agent';
  id: string;
}

/** One channel message. Same fields as the API's `ChannelMessage`. */
export interface ChannelMessage {
  message_id: string;
  space_id: string;
  seq: number;
  /** Null: a top-level message. */
  thread_root_id: string | null;
  author_kind: ChannelAuthorKind;
  author_user_id: string | null;
  author_agent_name: string | null;
  /** The session an agent post came from ("View activity"). */
  session_id: string | null;
  request_message_id: string | null;
  /** Markdown with mention tokens. Empty once deleted. */
  text: string;
  mentions: ChannelMentions;
  attachments: ChannelAttachment[];
  /** A thread reply also shown in the channel. */
  also_in_channel: boolean;
  /** Root only (0 / null / [] otherwise). */
  reply_count: number;
  last_reply_at: string | null;
  reply_participants: ChannelReplyParticipant[];
  reactions: ChannelReaction[];
  client_id: string | null;
  edited_at: string | null;
  deleted_at: string | null;
  created_at: string;
  /** SDK only: an optimistic post not confirmed by the server yet. */
  pending?: boolean;
  /** SDK only: an optimistic post the server refused. */
  failed?: boolean;
}

/** `GET /spaces/:spaceId/messages`: top-level messages, oldest first within the page. */
export interface ChannelMessagePage {
  messages: ChannelMessage[];
  has_more_before: boolean;
  has_more_after: boolean;
  /** The space's newest seq (thread replies included). */
  last_seq: number;
}

export interface ChannelMessagePageQuery {
  /** The newest page older than this seq. */
  beforeSeq?: number;
  /** The oldest page newer than this seq. */
  afterSeq?: number;
  /** 1–200, default 50. */
  limit?: number;
}

/** A thread: the root and its live replies, oldest first. */
export interface ChannelThread {
  root: ChannelMessage;
  replies: ChannelMessage[];
  has_more: boolean;
}

/** `POST /spaces/:spaceId/messages`. `client_id` makes a retry idempotent. */
export interface ChannelMessagePostInput {
  text: string;
  client_id: string;
  thread_root_id?: string;
  also_in_channel?: boolean;
  attachments?: ChannelAttachment[];
}

export interface ChannelMessagePostResult {
  message: ChannelMessage;
  /** False: a repeat of an earlier post with the same `client_id`. */
  created: boolean;
}

export interface ChannelReactionResult {
  message_id: string;
  reactions: ChannelReaction[];
  /** False: the reaction was already there (add) or already gone (remove). */
  changed: boolean;
}

/** A person's read position in a space (`thread_root_id` null) or a thread. */
export interface ChannelReadState {
  space_id: string;
  thread_root_id: string | null;
  last_read_seq: number;
  muted: boolean;
}

/**
 * `POST /spaces/:spaceId/read`. No `seq`: read to the newest message. A plain
 * read only moves forward; `mark_unread` sets the position to `seq - 1`.
 */
export interface ChannelReadInput {
  seq?: number;
  thread_root_id?: string;
  mark_unread?: boolean;
  muted?: boolean;
}

export type ChannelAgentRunState = 'queued' | 'working' | 'done' | 'failed' | 'stopped';

/** One agent wake: 👀 on the trigger, the "working" line, Stop, Retry. */
export interface ChannelAgentRun {
  run_id: string;
  space_id: string;
  thread_root_id: string | null;
  agent_name: string;
  session_id: string | null;
  trigger_message_id: string | null;
  state: ChannelAgentRunState;
  step: string | null;
  error: string | null;
  started_at: string | null;
  ended_at: string | null;
  created_at: string;
  updated_at: string;
}

/** One space of the overview. */
export interface ChannelOverviewSpace {
  space_id: string;
  kind: 'channel' | 'dm' | 'direct';
  last_seq: number;
  last_read_seq: number;
  unread_count: number;
  mention_count: number;
  unread_threads: number;
  muted: boolean;
  last_message_at: string | null;
  working_runs: ChannelAgentRun[];
  /** `direct` only: the participants, the caller included. */
  participant_ids: string[];
}

/** `GET /channels/overview`. `cursor` starts the stream. */
export interface ChannelOverview {
  spaces: ChannelOverviewSpace[];
  inbox_unread: number;
  cursor: number;
}

export type ChannelInboxTab = 'all' | 'threads' | 'mentions' | 'dms' | 'reactions';

export interface ChannelInboxItem {
  kind: 'mention' | 'thread_reply' | 'dm' | 'reaction';
  space_id: string;
  message: ChannelMessage;
  unread: boolean;
  at: string;
  reaction: { emoji: string; user_id: string | null; agent_name: string | null } | null;
}

export interface ChannelInbox {
  tab: ChannelInboxTab;
  items: ChannelInboxItem[];
}

export interface ChannelSearchResult {
  query: string;
  messages: ChannelMessage[];
  spaces: { space_id: string; kind: 'channel' | 'dm' | 'direct'; name: string; slug: string | null; description: string | null }[];
  people: { user_id: string; name: string; avatar_url: string | null }[];
  agents: { name: string }[];
}

/** `POST /spaces/direct`: the people (the caller is added) and optional agents. */
export interface ChannelDirectInput {
  user_ids: string[];
  agents?: string[];
}

export interface ChannelDirectResult {
  space_id: string;
  kind: 'direct';
  name: string;
  participant_ids: string[];
  agents: string[];
  /** False: the DM with exactly these people already existed. */
  created: boolean;
}

/** A thread root's summary, as `thread.updated` carries it. */
export interface ChannelThreadSummary {
  message_id: string;
  space_id: string;
  reply_count: number;
  last_reply_at: string | null;
  reply_participants: ChannelReplyParticipant[];
}

const wsPath = (projectId: string) => `/workspaces/${encodeURIComponent(projectId)}`;
const spacePath = (projectId: string, spaceId: string) => `${wsPath(projectId)}/spaces/${encodeURIComponent(spaceId)}`;
const messagePath = (projectId: string, messageId: string) => `${wsPath(projectId)}/channel-messages/${encodeURIComponent(messageId)}`;

/** A page of a channel's top-level messages. No cursor: the newest page. */
export async function listChannelMessages(projectId: string, spaceId: string, query: ChannelMessagePageQuery = {}): Promise<ChannelMessagePage> {
  const params = new URLSearchParams();
  if (query.beforeSeq !== undefined) params.set('before_seq', String(query.beforeSeq));
  if (query.afterSeq !== undefined) params.set('after_seq', String(query.afterSeq));
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  return unwrap(await backendApi.get<ChannelMessagePage>(`${spacePath(projectId, spaceId)}/messages${querySuffix(params)}`));
}

/** A thread: its root and live replies. */
export async function getChannelThread(projectId: string, spaceId: string, rootMessageId: string): Promise<ChannelThread> {
  return unwrap(await backendApi.get<ChannelThread>(`${spacePath(projectId, spaceId)}/messages/${encodeURIComponent(rootMessageId)}/thread`));
}

/** Post as the signed-in person. Idempotent on `client_id` ({@link newChannelClientId}). */
export async function postChannelMessage(projectId: string, spaceId: string, input: ChannelMessagePostInput): Promise<ChannelMessagePostResult> {
  return unwrap(await backendApi.post<ChannelMessagePostResult>(`${spacePath(projectId, spaceId)}/messages`, input));
}

/** The author replaces a message's text. */
export async function editChannelMessage(projectId: string, messageId: string, text: string): Promise<ChannelMessage> {
  return unwrap(await backendApi.patch<ChannelMessage>(messagePath(projectId, messageId), { text }));
}

/** The author deletes a message. */
export async function deleteChannelMessage(projectId: string, messageId: string): Promise<void> {
  unwrap(await backendApi.delete<{ ok: true }>(messagePath(projectId, messageId)));
}

/** React with one emoji. A repeat is a no-op (`changed: false`). */
export async function addChannelReaction(projectId: string, messageId: string, emoji: string): Promise<ChannelReactionResult> {
  return unwrap(await backendApi.put<ChannelReactionResult>(`${messagePath(projectId, messageId)}/reactions/${encodeURIComponent(emoji)}`));
}

/** Take one's reaction back. */
export async function removeChannelReaction(projectId: string, messageId: string, emoji: string): Promise<ChannelReactionResult> {
  return unwrap(await backendApi.delete<ChannelReactionResult>(`${messagePath(projectId, messageId)}/reactions/${encodeURIComponent(emoji)}`));
}

/** Move a read position, mark unread, or mute. */
export async function markChannelRead(projectId: string, spaceId: string, input: ChannelReadInput = {}): Promise<ChannelReadState> {
  return unwrap(await backendApi.post<ChannelReadState>(`${spacePath(projectId, spaceId)}/read`, input));
}

/** Every space and every followed thread read to its newest message. */
export async function markAllChannelsRead(projectId: string): Promise<{ spaces: number }> {
  return unwrap(await backendApi.post<{ spaces: number }>(`${wsPath(projectId)}/channels/read-all`, {}));
}

/** Say the person is typing. Not stored; send at most every 3 s. */
export async function sendChannelTyping(projectId: string, spaceId: string, options: { threadRootId?: string } = {}): Promise<void> {
  unwrap(
    await backendApi.post<{ ok: true }>(
      `${spacePath(projectId, spaceId)}/typing`,
      options.threadRootId ? { thread_root_id: options.threadRootId } : {},
    ),
  );
}

/** Unread state of every space the person may read. */
export async function getChannelOverview(projectId: string): Promise<ChannelOverview> {
  return unwrap(await backendApi.get<ChannelOverview>(`${wsPath(projectId)}/channels/overview`));
}

/** The activity inbox, newest first. */
export async function getChannelInbox(projectId: string, query: { tab?: ChannelInboxTab; unread?: boolean } = {}): Promise<ChannelInbox> {
  const params = new URLSearchParams({ tab: query.tab ?? 'all' });
  if (query.unread) params.set('unread', '1');
  return unwrap(await backendApi.get<ChannelInbox>(`${wsPath(projectId)}/channels/inbox${querySuffix(params)}`));
}

/** Messages, channels, people and agents that match `q`. */
export async function searchChannels(projectId: string, q: string): Promise<ChannelSearchResult> {
  return unwrap(await backendApi.get<ChannelSearchResult>(`${wsPath(projectId)}/channels/search${querySuffix(new URLSearchParams({ q }))}`));
}

/** Open the person DM with exactly these people, or reuse it. */
export async function openDirectMessage(projectId: string, input: ChannelDirectInput): Promise<ChannelDirectResult> {
  return unwrap(await backendApi.post<ChannelDirectResult>(`${wsPath(projectId)}/spaces/direct`, input));
}

/** A fresh `client_id` for {@link postChannelMessage}. Works where `crypto.randomUUID` is missing (older React Native). */
export function newChannelClientId(): string {
  const cryptoApi = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (typeof cryptoApi?.randomUUID === 'function') return cryptoApi.randomUUID();
  return `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}${Math.random().toString(36).slice(2, 12)}`;
}
