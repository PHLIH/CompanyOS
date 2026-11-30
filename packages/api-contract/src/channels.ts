/**
 * Channels v2: `/v1/workspaces/:workspaceId/…` (project flag `channels`).
 *
 * A channel is a messaging surface. It stores its own messages and is never a
 * session. People and agents share channels, threads, agent DMs (`dm`) and
 * person DMs (`direct`). An agent works in its own ordinary session and posts
 * back through an explicit command; its session stays a session.
 *
 * Mention tokens in `text`: `<@user:UUID>`, `<@agent:NAME>`, `<#space:UUID>`.
 * Clients render them as chips. The server parses them into `mentions`.
 *
 * `seq` is strictly increasing per space and shared by top-level messages and
 * thread replies. Read state is a `last_read_seq` per space and per thread.
 *
 * Live updates: `GET /channels/stream?cursor=` (SSE). Every frame's `id:` is
 * its `event_id`; a reconnect passes the last one as `cursor` (or
 * `Last-Event-ID`). A `resync` frame means the cursor is older than the
 * outbox (24 h) or unknown: refetch everything, then continue.
 *
 * Errors: `403 feature_disabled` (flag off), `404 space_not_found`,
 * `404 message_not_found`, `403 not_author`, `409 client_id_conflict`,
 * `422 channel_invalid`.
 */
import { z } from 'zod';

export const CHANNEL_LIMITS = {
  /** Most characters in one message. */
  text_chars: 40_000,
  /** Most messages one page returns. */
  page_messages: 200,
  /** Default page size. */
  page_default: 50,
  /** Most replies one thread read returns. */
  thread_replies: 1_000,
  /** Most attachments on one message. */
  attachments: 20,
  /** Most participants in one person DM, the caller included. */
  direct_participants: 9,
  /** Most inbox items one read returns. */
  inbox_items: 100,
  /** Most search results per kind. */
  search_results: 50,
  /** Distinct reply authors kept on a thread root. */
  reply_participants: 3,
  /** Characters in a client id. */
  client_id_chars: 128,
} as const;

export const CHANNEL_AUTHOR_KINDS = ['person', 'agent', 'system'] as const;
export type ChannelAuthorKind = (typeof CHANNEL_AUTHOR_KINDS)[number];

export const ChannelMentionsSchema = z
  .object({
    users: z.array(z.string()),
    agents: z.array(z.string()),
    spaces: z.array(z.string()),
  })
  .strict();
export type ChannelMentions = z.infer<typeof ChannelMentionsSchema>;

export const ChannelAttachmentSchema = z
  .object({
    name: z.string().min(1).max(512),
    /** An https URL, or a Drive path in `path`. */
    url: z.string().max(4_096).optional(),
    path: z.string().max(4_096).optional(),
    mime: z.string().max(255).optional(),
    size: z.number().int().nonnegative().optional(),
  })
  .strict();
export type ChannelAttachment = z.infer<typeof ChannelAttachmentSchema>;

/** One emoji on a message: who put it there. */
export const ChannelReactionSchema = z
  .object({
    emoji: z.string(),
    count: z.number().int(),
    user_ids: z.array(z.string()),
    agent_names: z.array(z.string()),
  })
  .strict();
export type ChannelReaction = z.infer<typeof ChannelReactionSchema>;

/** A reply author on a thread root. */
export const ChannelReplyParticipantSchema = z
  .object({ kind: z.enum(['person', 'agent']), id: z.string() })
  .strict();
export type ChannelReplyParticipant = z.infer<typeof ChannelReplyParticipantSchema>;

export const ChannelMessageSchema = z
  .object({
    message_id: z.string(),
    space_id: z.string(),
    seq: z.number().int(),
    /** Null: a top-level message. */
    thread_root_id: z.string().nullable(),
    author_kind: z.enum(CHANNEL_AUTHOR_KINDS),
    /** Set when `author_kind` is `person`. */
    author_user_id: z.string().nullable(),
    /** Set when `author_kind` is `agent`. */
    author_agent_name: z.string().nullable(),
    /** The session an agent post came from (View activity). */
    session_id: z.string().nullable(),
    /** The message an agent post answers. */
    request_message_id: z.string().nullable(),
    /** Markdown with mention tokens. Empty once deleted. */
    text: z.string(),
    mentions: ChannelMentionsSchema,
    attachments: z.array(ChannelAttachmentSchema),
    /** A thread reply also shown in the channel. */
    also_in_channel: z.boolean(),
    /** Root only (0 / null / [] otherwise). */
    reply_count: z.number().int(),
    last_reply_at: z.string().nullable(),
    reply_participants: z.array(ChannelReplyParticipantSchema),
    reactions: z.array(ChannelReactionSchema),
    client_id: z.string().nullable(),
    edited_at: z.string().nullable(),
    deleted_at: z.string().nullable(),
    created_at: z.string(),
  })
  .strict();
export type ChannelMessage = z.infer<typeof ChannelMessageSchema>;

/**
 * `GET /spaces/:spaceId/messages?before_seq&after_seq&limit`: top-level
 * messages and `also_in_channel` replies, oldest first within the page. No
 * cursor: the newest page. `before_seq`: the newest page older than it.
 * `after_seq`: the oldest page newer than it.
 */
export const ChannelMessagePageSchema = z
  .object({
    messages: z.array(ChannelMessageSchema),
    /** Older messages exist before the first one. */
    has_more_before: z.boolean(),
    /** Newer messages exist after the last one. */
    has_more_after: z.boolean(),
    /** The space's newest seq (thread replies included). */
    last_seq: z.number().int(),
  })
  .strict();
export type ChannelMessagePage = z.infer<typeof ChannelMessagePageSchema>;

/** `GET /spaces/:spaceId/messages/:messageId/thread`: the root and its replies, oldest first. */
export const ChannelThreadSchema = z
  .object({
    root: ChannelMessageSchema,
    replies: z.array(ChannelMessageSchema),
    has_more: z.boolean(),
  })
  .strict();
export type ChannelThread = z.infer<typeof ChannelThreadSchema>;

/** `POST /spaces/:spaceId/messages`. Idempotent on `client_id`: a repeat returns the stored message with `created: false`. */
export const ChannelMessagePostInputSchema = z
  .object({
    text: z.string().max(CHANNEL_LIMITS.text_chars),
    thread_root_id: z.string().uuid().optional(),
    also_in_channel: z.boolean().optional(),
    attachments: z.array(ChannelAttachmentSchema).max(CHANNEL_LIMITS.attachments).optional(),
    client_id: z.string().min(1).max(CHANNEL_LIMITS.client_id_chars),
  })
  .strict();
export type ChannelMessagePostInput = z.infer<typeof ChannelMessagePostInputSchema>;

export const ChannelMessagePostResultSchema = z
  .object({ message: ChannelMessageSchema, created: z.boolean() })
  .strict();
export type ChannelMessagePostResult = z.infer<typeof ChannelMessagePostResultSchema>;

/** `PATCH /channel-messages/:messageId`: the author replaces the text. */
export const ChannelMessageEditInputSchema = z
  .object({ text: z.string().min(1).max(CHANNEL_LIMITS.text_chars) })
  .strict();
export type ChannelMessageEditInput = z.infer<typeof ChannelMessageEditInputSchema>;

/** `PUT` / `DELETE /channel-messages/:messageId/reactions/:emoji`: the message's reactions after the change. */
export const ChannelReactionResultSchema = z
  .object({ message_id: z.string(), reactions: z.array(ChannelReactionSchema), changed: z.boolean() })
  .strict();
export type ChannelReactionResult = z.infer<typeof ChannelReactionResultSchema>;

/** A person's read position in a space (`thread_root_id` null) or a thread. */
export const ChannelReadStateSchema = z
  .object({
    space_id: z.string(),
    thread_root_id: z.string().nullable(),
    last_read_seq: z.number().int(),
    muted: z.boolean(),
  })
  .strict();
export type ChannelReadState = z.infer<typeof ChannelReadStateSchema>;

/**
 * `POST /spaces/:spaceId/read`. `seq` only moves the position forward, unless
 * `mark_unread` sets it to `seq - 1` ("Mark unread" on that message). `muted`
 * (space rows only) mutes or unmutes the space.
 */
export const ChannelReadInputSchema = z
  .object({
    seq: z.number().int().nonnegative().optional(),
    thread_root_id: z.string().uuid().optional(),
    mark_unread: z.boolean().optional(),
    muted: z.boolean().optional(),
  })
  .strict();
export type ChannelReadInput = z.infer<typeof ChannelReadInputSchema>;

export const CHANNEL_AGENT_RUN_STATES = ['queued', 'working', 'done', 'failed', 'stopped'] as const;
export type ChannelAgentRunState = (typeof CHANNEL_AGENT_RUN_STATES)[number];

/** One agent wake: 👀 on the trigger, the "working" line, Stop, Retry. */
export const ChannelAgentRunSchema = z
  .object({
    run_id: z.string(),
    space_id: z.string(),
    thread_root_id: z.string().nullable(),
    agent_name: z.string(),
    session_id: z.string().nullable(),
    trigger_message_id: z.string().nullable(),
    state: z.enum(CHANNEL_AGENT_RUN_STATES),
    step: z.string().nullable(),
    error: z.string().nullable(),
    started_at: z.string().nullable(),
    ended_at: z.string().nullable(),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .strict();
export type ChannelAgentRun = z.infer<typeof ChannelAgentRunSchema>;

/** One space of `GET /channels/overview`. */
export const ChannelOverviewSpaceSchema = z
  .object({
    space_id: z.string(),
    kind: z.enum(['channel', 'dm', 'direct']),
    /** The newest seq (thread replies included). */
    last_seq: z.number().int(),
    last_read_seq: z.number().int(),
    /** Top-level messages (and `also_in_channel` replies) by someone else after `last_read_seq`. */
    unread_count: z.number().int(),
    /** Of the unread messages and unread thread replies: the ones that mention the caller, plus every unread message of a DM. */
    mention_count: z.number().int(),
    /** Threads the caller follows (wrote in or was mentioned in) with a reply by someone else after their thread position. */
    unread_threads: z.number().int(),
    muted: z.boolean(),
    last_message_at: z.string().nullable(),
    /** Agent runs still `queued` or `working`. */
    working_runs: z.array(ChannelAgentRunSchema),
    /** `direct` only: the participants, the caller included. Empty otherwise. */
    participant_ids: z.array(z.string()),
  })
  .strict();
export type ChannelOverviewSpace = z.infer<typeof ChannelOverviewSpaceSchema>;

/** `GET /channels/overview`: every space the caller may see, with its unread state. */
export const ChannelOverviewSchema = z
  .object({
    spaces: z.array(ChannelOverviewSpaceSchema),
    /** Unread inbox items (mentions, thread replies, DMs, reactions). */
    inbox_unread: z.number().int(),
    /** The stream cursor at the time of the read: pass it to `GET /channels/stream?cursor=`. */
    cursor: z.number().int(),
  })
  .strict();
export type ChannelOverview = z.infer<typeof ChannelOverviewSchema>;

export const CHANNEL_INBOX_TABS = ['all', 'threads', 'mentions', 'dms', 'reactions'] as const;
export type ChannelInboxTab = (typeof CHANNEL_INBOX_TABS)[number];

/** One line of the activity inbox. */
export const ChannelInboxItemSchema = z
  .object({
    kind: z.enum(['mention', 'thread_reply', 'dm', 'reaction']),
    space_id: z.string(),
    message: ChannelMessageSchema,
    /** Newer than the caller's read position for its space or thread. */
    unread: z.boolean(),
    at: z.string(),
    /** `reaction` only: who reacted with what. */
    reaction: z
      .object({ emoji: z.string(), user_id: z.string().nullable(), agent_name: z.string().nullable() })
      .strict()
      .nullable(),
  })
  .strict();
export type ChannelInboxItem = z.infer<typeof ChannelInboxItemSchema>;

/** `GET /channels/inbox?tab=&unread=1`: newest first. */
export const ChannelInboxSchema = z
  .object({ tab: z.enum(CHANNEL_INBOX_TABS), items: z.array(ChannelInboxItemSchema) })
  .strict();
export type ChannelInbox = z.infer<typeof ChannelInboxSchema>;

/** `GET /channels/search?q=`: messages the caller may read, then channels, people and agents. */
export const ChannelSearchResultSchema = z
  .object({
    query: z.string(),
    messages: z.array(ChannelMessageSchema),
    spaces: z.array(
      z
        .object({
          space_id: z.string(),
          kind: z.enum(['channel', 'dm', 'direct']),
          name: z.string(),
          slug: z.string().nullable(),
          description: z.string().nullable(),
        })
        .strict(),
    ),
    people: z.array(z.object({ user_id: z.string(), name: z.string(), avatar_url: z.string().nullable() }).strict()),
    agents: z.array(z.object({ name: z.string() }).strict()),
  })
  .strict();
export type ChannelSearchResult = z.infer<typeof ChannelSearchResultSchema>;

/**
 * `POST /spaces/direct`: open the person DM with exactly these people (the
 * caller is added), or reuse the one that exists. `agents`: agents in it too.
 */
export const ChannelDirectInputSchema = z
  .object({
    user_ids: z.array(z.string().uuid()).min(1).max(CHANNEL_LIMITS.direct_participants - 1),
    agents: z.array(z.string().min(1).max(128)).max(10).optional(),
  })
  .strict();
export type ChannelDirectInput = z.infer<typeof ChannelDirectInputSchema>;

export const ChannelDirectResultSchema = z
  .object({
    space_id: z.string(),
    kind: z.literal('direct'),
    name: z.string(),
    participant_ids: z.array(z.string()),
    agents: z.array(z.string()),
    created: z.boolean(),
  })
  .strict();
export type ChannelDirectResult = z.infer<typeof ChannelDirectResultSchema>;

/** `POST /spaces/:spaceId/typing`. Sent at most every 3 s while a person types; a client hides the dots 6 s after the last one. */
export const ChannelTypingInputSchema = z
  .object({ thread_root_id: z.string().uuid().optional() })
  .strict();
export type ChannelTypingInput = z.infer<typeof ChannelTypingInputSchema>;

/** A thread root's summary, as `thread.updated` carries it. */
export const ChannelThreadSummarySchema = z
  .object({
    message_id: z.string(),
    space_id: z.string(),
    reply_count: z.number().int(),
    last_reply_at: z.string().nullable(),
    reply_participants: z.array(ChannelReplyParticipantSchema),
  })
  .strict();
export type ChannelThreadSummary = z.infer<typeof ChannelThreadSummarySchema>;

export const CHANNEL_STREAM_EVENT_TYPES = [
  'message.created',
  'message.updated',
  'message.deleted',
  'reaction.added',
  'reaction.removed',
  'thread.updated',
  'agent_run.updated',
  'read.updated',
  'space.updated',
  'typing',
  'resync',
  'ready',
  'heartbeat',
] as const;
export type ChannelStreamEventType = (typeof CHANNEL_STREAM_EVENT_TYPES)[number];

const eventBase = {
  /** The outbox id. Null for `typing`, `ready`, `resync` and `heartbeat` (not stored). */
  event_id: z.number().int().nullable(),
  space_id: z.string().nullable(),
  at: z.string(),
};

/** One SSE frame of `GET /channels/stream`. The SSE `event:` is `type`; `data:` is this object. */
export const ChannelStreamEventSchema = z.discriminatedUnion('type', [
  z.object({ ...eventBase, type: z.literal('message.created'), payload: z.object({ message: ChannelMessageSchema }).strict() }).strict(),
  z.object({ ...eventBase, type: z.literal('message.updated'), payload: z.object({ message: ChannelMessageSchema }).strict() }).strict(),
  z
    .object({
      ...eventBase,
      type: z.literal('message.deleted'),
      payload: z.object({ message_id: z.string(), thread_root_id: z.string().nullable(), seq: z.number().int() }).strict(),
    })
    .strict(),
  z
    .object({
      ...eventBase,
      type: z.literal('reaction.added'),
      payload: z
        .object({
          message_id: z.string(),
          emoji: z.string(),
          user_id: z.string().nullable(),
          agent_name: z.string().nullable(),
          reactions: z.array(ChannelReactionSchema),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      ...eventBase,
      type: z.literal('reaction.removed'),
      payload: z
        .object({
          message_id: z.string(),
          emoji: z.string(),
          user_id: z.string().nullable(),
          agent_name: z.string().nullable(),
          reactions: z.array(ChannelReactionSchema),
        })
        .strict(),
    })
    .strict(),
  z.object({ ...eventBase, type: z.literal('thread.updated'), payload: z.object({ thread: ChannelThreadSummarySchema }).strict() }).strict(),
  z.object({ ...eventBase, type: z.literal('agent_run.updated'), payload: z.object({ run: ChannelAgentRunSchema }).strict() }).strict(),
  z.object({ ...eventBase, type: z.literal('read.updated'), payload: z.object({ read_state: ChannelReadStateSchema }).strict() }).strict(),
  z.object({ ...eventBase, type: z.literal('space.updated'), payload: z.object({ reason: z.string() }).strict() }).strict(),
  z
    .object({
      ...eventBase,
      type: z.literal('typing'),
      payload: z.object({ user_id: z.string(), thread_root_id: z.string().nullable() }).strict(),
    })
    .strict(),
  z.object({ ...eventBase, type: z.literal('resync'), payload: z.object({ reason: z.string(), cursor: z.number().int() }).strict() }).strict(),
  z.object({ ...eventBase, type: z.literal('ready'), payload: z.object({ cursor: z.number().int() }).strict() }).strict(),
  /** Every 25 s: the connection is alive. A client that hears nothing for 75 s reconnects. */
  z.object({ ...eventBase, type: z.literal('heartbeat'), payload: z.object({}).strict() }).strict(),
]);
export type ChannelStreamEvent = z.infer<typeof ChannelStreamEventSchema>;
