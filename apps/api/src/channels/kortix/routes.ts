/**
 * Channels v2, the People routes (`/v1/workspaces/:workspaceId/…`, flag
 * `channels`). A channel is a messaging surface with its own messages; it is
 * never a session. The rules live in this folder's services.
 *
 * GET    /spaces/:spaceId/messages?before_seq&after_seq&limit   the channel page
 * GET    /spaces/:spaceId/messages/:messageId/thread            a thread
 * POST   /spaces/:spaceId/messages                              post (idempotent on client_id)
 * PATCH  /channel-messages/:messageId                           the author edits
 * DELETE /channel-messages/:messageId                           the author deletes
 * PUT    /channel-messages/:messageId/reactions/:emoji          react
 * DELETE /channel-messages/:messageId/reactions/:emoji          take a reaction back
 * POST   /spaces/:spaceId/read                                  read position, mark unread, mute
 * POST   /channels/read-all                                     everything read
 * POST   /spaces/:spaceId/typing                                "is typing" (not stored)
 * GET    /channels/overview                                     unread and mention counts per space
 * GET    /channels/inbox?tab&unread                             the activity inbox
 * GET    /channels/search?q                                     messages, channels, people, agents
 * GET    /channels/stream?cursor                                SSE: every live change
 * POST   /spaces/direct                                         open or reuse a person DM
 *
 * Every route acts for a person. A session-bound token gets 403
 * `person_route`: an agent posts from its session with `kortix messages send`.
 */
import { createRoute, z, type RouteConfig } from '@hono/zod-openapi';
import {
  CHANNEL_INBOX_TABS,
  ChannelDirectInputSchema,
  ChannelDirectResultSchema,
  ChannelInboxSchema,
  ChannelMessageEditInputSchema,
  ChannelMessagePageSchema,
  ChannelMessagePostInputSchema,
  ChannelMessagePostResultSchema,
  ChannelMessageSchema,
  ChannelOverviewSchema,
  ChannelReactionResultSchema,
  ChannelReadInputSchema,
  ChannelReadStateSchema,
  ChannelSearchResultSchema,
  ChannelThreadSchema,
  ChannelTypingInputSchema,
  type ChannelInboxTab,
} from '@kortix/api-contract';
import type { Context } from 'hono';
import type { ZodType } from 'zod';
import { requireFeatureFlag } from '../../feature-flags/gate';
import { isProjectSessionPrincipal } from '../../iam/agent-scope';
import { logger } from '../../lib/logger';
import { callerKortixSessionId } from '../../middleware/caller-session';
import { auth, errors, json, lenientBody } from '../../openapi';
import { loadProjectAgents, loadProjectForUser, projectsApp } from '../../projects/surface';
import { readJsonObject } from '../../shared/http-body';
import { workspaceIdParam } from '../../shared/route-params';
import type { AppEnv } from '../../types';
import { loadReadableSpace } from './access';
import { dispatchPostedMessage } from './bridge';
import { openDirect } from './direct';
import { deleteMessage, editMessage, listMessages, loadReadableMessage, postMessage, readThread } from './messages';
import { channelInbox, channelOverview } from './overview';
import { isChannelEmoji, personReaction } from './reactions';
import { markAllRead, markRead } from './read-state';
import { channelSearch } from './search';
import { CHANNEL_STREAM_HEADERS, openChannelStream, parseStreamCursor } from './stream';
import { sendTyping } from './typing';
import { ChannelError, type ChannelActor } from './types';

const projectParams = z.object({ workspaceId: z.string() });
const spaceParams = projectParams.extend({ spaceId: z.string() });
const messageParams = projectParams.extend({ messageId: z.string() });
const threadParams = spaceParams.extend({ messageId: z.string() });
const reactionParams = messageParams.extend({ emoji: z.string() });
const OkSchema = z.object({ ok: z.literal(true) });

const PERSON_ROUTE = {
  error: 'This route acts for a person. A session posts with `kortix messages send` (POST /sessions/:sessionId/channel/messages).',
  code: 'person_route',
} as const;

type LoadedProject = NonNullable<Awaited<ReturnType<typeof loadProjectForUser>>>;

/** The gate of every route here: a person, the workspace (`session` access) and the `channels` flag. */
async function loadCaller(c: Context<AppEnv>): Promise<Response | { actor: ChannelActor; loaded: LoadedProject }> {
  if (isProjectSessionPrincipal(c)) return c.json(PERSON_ROUTE, 403);
  const loaded = await loadProjectForUser(c, workspaceIdParam(c)!, 'session');
  if (!loaded) return c.json({ error: 'Not found' }, 404);
  const gate = requireFeatureFlag(c, loaded.row.metadata, 'channels');
  if (gate) return gate;
  return {
    loaded,
    actor: {
      projectId: loaded.row.projectId,
      accountId: loaded.row.accountId,
      userId: loaded.userId,
      bound: callerKortixSessionId(c),
    },
  };
}

/** A service refusal as its HTTP answer; anything else rethrows. */
function refusal(c: Context<AppEnv>, error: unknown): Response {
  if (error instanceof ChannelError) return c.json({ error: error.message, code: error.code }, error.status);
  throw error;
}

/** Run `fn` for a gated caller, mapping a `ChannelError` to its answer. */
async function withCaller(c: Context<AppEnv>, fn: (caller: { actor: ChannelActor; loaded: LoadedProject }) => Promise<Response>): Promise<Response> {
  const caller = await loadCaller(c);
  if (caller instanceof Response) return caller;
  try {
    return await fn(caller);
  } catch (error) {
    return refusal(c, error);
  }
}

/** The JSON body parsed by `schema`; a 422 `channel_invalid` naming the issues otherwise. */
async function parseBody<T>(c: Context<AppEnv>, schema: ZodType<T>): Promise<T> {
  const parsed = schema.safeParse(await readJsonObject(c));
  if (!parsed.success) {
    const detail = parsed.error.issues.slice(0, 5).map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`).join('; ');
    throw new ChannelError(422, 'channel_invalid', detail);
  }
  return parsed.data;
}

function intQuery(value: string | undefined): number | undefined {
  if (value === undefined || value === '') return undefined;
  if (!/^\d{1,15}$/.test(value)) throw new ChannelError(422, 'channel_invalid', `Expected a whole number, got "${value.slice(0, 40)}".`);
  return Number(value);
}

/** The project's agents a person may address: enabled, not subagent-only. */
async function personCallableAgents(loaded: LoadedProject): Promise<string[]> {
  const agents = await loadProjectAgents(loaded.row, { forceRefresh: 'tip-proof' });
  return agents.specs.filter((spec) => spec.enabled && !spec.subagent && !spec.hidden).map((spec) => spec.name);
}

/**
 * Register one route. Every handler here answers through `withCaller`, whose
 * error mapping returns a plain `Response`; the declared responses document
 * the wire, the contract schemas type the bodies.
 */
function route<R extends RouteConfig>(config: R, handler: (c: Context<AppEnv>) => Promise<Response>): void {
  projectsApp.openapi(createRoute(config), handler as never);
}

export function registerKortixChannelRoutes(): void {
  route({
      method: 'get',
      path: '/{workspaceId}/spaces/{spaceId}/messages',
      tags: ['channels'],
      summary: 'List channel messages',
      description:
        'Top-level messages and `also_in_channel` replies, oldest first within the page. No cursor: the newest page. ' +
        '`before_seq`: the newest page older than it. `after_seq`: the oldest page newer than it. `limit` 1–200 (default 50).',
      ...auth,
      request: {
        params: spaceParams,
        query: z.object({ before_seq: z.string().optional(), after_seq: z.string().optional(), limit: z.string().optional() }),
      },
      responses: { 200: json(ChannelMessagePageSchema, 'A page of messages'), ...errors(403, 404, 422) },
    },
    async (c) =>
      withCaller(c, async ({ actor }) => {
        const page = await listMessages(actor, c.req.param('spaceId')!, {
          beforeSeq: intQuery(c.req.query('before_seq')),
          afterSeq: intQuery(c.req.query('after_seq')),
          limit: intQuery(c.req.query('limit')),
        });
        return c.json(page, 200);
      }),
  );

  route({
      method: 'get',
      path: '/{workspaceId}/spaces/{spaceId}/messages/{messageId}/thread',
      tags: ['channels'],
      summary: 'Read a thread',
      description: 'The root and its live replies, oldest first (at most 1,000).',
      ...auth,
      request: { params: threadParams },
      responses: { 200: json(ChannelThreadSchema, 'The thread'), ...errors(403, 404) },
    },
    async (c) =>
      withCaller(c, async ({ actor }) => c.json(await readThread(actor, c.req.param('spaceId')!, c.req.param('messageId')!), 200)),
  );

  route({
      method: 'post',
      path: '/{workspaceId}/spaces/{spaceId}/messages',
      tags: ['channels'],
      summary: 'Post a channel message',
      description:
        'Body `{ text, thread_root_id?, also_in_channel?, attachments?, client_id }`. Mention tokens: `<@user:UUID>`, ' +
        '`<@agent:NAME>`, `<#space:UUID>`. Idempotent on `client_id`: a repeat answers 200 with the stored message and ' +
        '`created: false`; a new post answers 201. A post to an archived channel answers 409 `space_archived`.',
      ...auth,
      request: {
        params: spaceParams,
        body: { content: { 'application/json': { schema: lenientBody(ChannelMessagePostInputSchema.shape) } } },
      },
      responses: {
        201: json(ChannelMessagePostResultSchema, 'Posted'),
        200: json(ChannelMessagePostResultSchema, 'A repeat of an earlier post'),
        ...errors(403, 404, 409, 422),
      },
    },
    async (c) =>
      withCaller(c, async ({ actor }) => {
        const input = await parseBody(c, ChannelMessagePostInputSchema);
        const space = await loadReadableSpace(actor, c.req.param('spaceId')!);
        const result = await postMessage({
          space,
          author: { kind: 'person', userId: actor.userId },
          text: input.text,
          threadRootId: input.thread_root_id ?? null,
          alsoInChannel: input.also_in_channel,
          attachments: input.attachments,
          clientId: input.client_id,
        });
        if (result.created) {
          void dispatchPostedMessage(result.message, actor).catch((error: unknown) =>
            logger.warn('[channels] agent dispatch failed', { messageId: result.message.message_id, error: String(error) }),
          );
        }
        return c.json(result, result.created ? 201 : 200);
      }),
  );

  route({
      method: 'patch',
      path: '/{workspaceId}/channel-messages/{messageId}',
      tags: ['channels'],
      summary: 'Edit a channel message',
      description: 'Body `{ text }`. Only the author edits; anyone else gets 403 `not_author`. Sets `edited_at`.',
      ...auth,
      request: { params: messageParams, body: { content: { 'application/json': { schema: lenientBody(ChannelMessageEditInputSchema.shape) } } } },
      responses: { 200: json(ChannelMessageSchema, 'The edited message'), ...errors(403, 404, 422) },
    },
    async (c) =>
      withCaller(c, async ({ actor }) => {
        const input = await parseBody(c, ChannelMessageEditInputSchema);
        const { row } = await loadReadableMessage(actor, c.req.param('messageId')!);
        return c.json(await editMessage(actor.projectId, row.messageId, { kind: 'person', userId: actor.userId }, input.text), 200);
      }),
  );

  route({
      method: 'delete',
      path: '/{workspaceId}/channel-messages/{messageId}',
      tags: ['channels'],
      summary: 'Delete a channel message',
      description: 'Only the author deletes. The text, attachments and reactions go; a root with replies stays as a tombstone.',
      ...auth,
      request: { params: messageParams },
      responses: { 200: json(OkSchema, 'Deleted'), ...errors(403, 404) },
    },
    async (c) =>
      withCaller(c, async ({ actor }) => {
        const { row } = await loadReadableMessage(actor, c.req.param('messageId')!);
        await deleteMessage(actor.projectId, row.messageId, { kind: 'person', userId: actor.userId });
        return c.json({ ok: true as const }, 200);
      }),
  );

  for (const method of ['put', 'delete'] as const) {
    route({
        method,
        path: '/{workspaceId}/channel-messages/{messageId}/reactions/{emoji}',
        tags: ['channels'],
        summary: method === 'put' ? 'React to a channel message' : 'Remove a reaction from a channel message',
        description:
          '`emoji` is one URL-encoded emoji (1–64 characters, no whitespace). Adding the same reaction twice and removing a missing ' +
          'one are no-ops (`changed: false`). Answers the message\'s reactions after the change.',
        ...auth,
        request: { params: reactionParams },
        responses: { 200: json(ChannelReactionResultSchema, 'The reactions'), ...errors(403, 404, 409, 422) },
      },
      async (c) =>
        withCaller(c, async ({ actor }) => {
          const emoji = c.req.param('emoji')!;
          if (!isChannelEmoji(emoji)) throw new ChannelError(422, 'channel_invalid', 'emoji is one emoji of 1 to 64 characters.');
          const result = await personReaction(actor, c.req.param('messageId')!, emoji, method === 'put');
          return c.json({ message_id: result.messageId, reactions: result.reactions, changed: result.changed }, 200);
        }),
    );
  }

  route({
      method: 'post',
      path: '/{workspaceId}/spaces/{spaceId}/read',
      tags: ['channels'],
      summary: 'Move a read position',
      description:
        'Body `{ seq?, thread_root_id?, mark_unread?, muted? }`. No `seq`: read to the newest message. A plain read only moves ' +
        'forward; `mark_unread: true` sets the position to `seq - 1`. `muted` mutes or unmutes the space.',
      ...auth,
      request: { params: spaceParams, body: { content: { 'application/json': { schema: lenientBody(ChannelReadInputSchema.shape) } } } },
      responses: { 200: json(ChannelReadStateSchema, 'The stored read state'), ...errors(403, 404, 422) },
    },
    async (c) =>
      withCaller(c, async ({ actor }) => c.json(await markRead(actor, c.req.param('spaceId')!, await parseBody(c, ChannelReadInputSchema)), 200)),
  );

  route({
      method: 'post',
      path: '/{workspaceId}/channels/read-all',
      tags: ['channels'],
      summary: 'Mark every channel read',
      description: 'Every space the caller may read, and every thread they follow, read to its newest message.',
      ...auth,
      request: { params: projectParams },
      responses: { 200: json(z.object({ spaces: z.number().int() }), 'How many spaces moved'), ...errors(403, 404) },
    },
    async (c) => withCaller(c, async ({ actor }) => c.json({ spaces: await markAllRead(actor) }, 200)),
  );

  route({
      method: 'post',
      path: '/{workspaceId}/spaces/{spaceId}/typing',
      tags: ['channels'],
      summary: 'Say the caller is typing',
      description: 'Body `{ thread_root_id? }`. Not stored: the people who read the space see a `typing` stream frame. Send at most every 3 s.',
      ...auth,
      request: { params: spaceParams, body: { content: { 'application/json': { schema: lenientBody(ChannelTypingInputSchema.shape) } } } },
      responses: { 200: json(OkSchema, 'Sent'), ...errors(403, 404, 422) },
    },
    async (c) =>
      withCaller(c, async ({ actor }) => {
        const input = await parseBody(c, ChannelTypingInputSchema);
        await sendTyping(actor, c.req.param('spaceId')!, input.thread_root_id ?? null);
        return c.json({ ok: true as const }, 200);
      }),
  );

  route({
      method: 'get',
      path: '/{workspaceId}/channels/overview',
      tags: ['channels'],
      summary: 'Unread state of every channel',
      description:
        'Per space the caller may read: newest seq, read position, unread and mention counts, unread followed threads, mute, ' +
        'working agent runs, and a person DM\'s participants. `cursor` starts `GET /channels/stream`.',
      ...auth,
      request: { params: projectParams },
      responses: { 200: json(ChannelOverviewSchema, 'The overview'), ...errors(403, 404) },
    },
    async (c) => withCaller(c, async ({ actor }) => c.json(await channelOverview(actor), 200)),
  );

  route({
      method: 'get',
      path: '/{workspaceId}/channels/inbox',
      tags: ['channels'],
      summary: 'The activity inbox',
      description:
        '`tab`: `all` (default), `threads` (replies in threads the caller follows), `mentions`, `dms`, `reactions` (on the ' +
        'caller\'s messages). `unread=1`: unread items only. Newest first, at most 100.',
      ...auth,
      request: { params: projectParams, query: z.object({ tab: z.string().optional(), unread: z.string().optional() }) },
      responses: { 200: json(ChannelInboxSchema, 'The inbox'), ...errors(403, 404, 422) },
    },
    async (c) =>
      withCaller(c, async ({ actor }) => {
        const tab = (c.req.query('tab') ?? 'all') as ChannelInboxTab;
        if (!(CHANNEL_INBOX_TABS as readonly string[]).includes(tab)) {
          throw new ChannelError(422, 'channel_invalid', `tab is one of ${CHANNEL_INBOX_TABS.join(', ')}.`);
        }
        const unread = c.req.query('unread');
        return c.json(await channelInbox(actor, { tab, unreadOnly: unread === '1' || unread === 'true' }), 200);
      }),
  );

  route({
      method: 'get',
      path: '/{workspaceId}/channels/search',
      tags: ['channels'],
      summary: 'Search channels',
      description: '`q` (1–200 characters): messages the caller may read (newest first, at most 50), then channels, people and agents by name.',
      ...auth,
      request: { params: projectParams, query: z.object({ q: z.string() }) },
      responses: { 200: json(ChannelSearchResultSchema, 'The results'), ...errors(403, 404, 422) },
    },
    async (c) =>
      withCaller(c, async ({ actor, loaded }) => {
        const agents = await personCallableAgents(loaded).catch(() => [] as string[]);
        return c.json(await channelSearch(actor, c.req.query('q') ?? '', agents), 200);
      }),
  );

  route({
      method: 'get',
      path: '/{workspaceId}/channels/stream',
      tags: ['channels'],
      summary: 'Stream every channel change',
      description:
        'A never-ending text/event-stream. Frames: `message.created/updated/deleted`, `reaction.added/removed`, ' +
        '`thread.updated`, `agent_run.updated`, `read.updated`, `space.updated`, `typing`, `resync`, `ready`. ' +
        'Resume with `?cursor=<last id>` or `Last-Event-ID`. `resync`: refetch, then continue from its cursor.',
      ...auth,
      request: { params: projectParams, query: z.object({ cursor: z.string().optional() }) },
      responses: {
        200: { description: 'The event stream', content: { 'text/event-stream': { schema: z.any() } } },
        ...errors(403, 404),
      },
    },
    async (c) =>
      withCaller(c, async ({ actor }) => {
        const cursor = parseStreamCursor(c.req.query('cursor'), c.req.header('last-event-id'));
        return new Response(openChannelStream(actor, cursor, c.req.raw.signal), { status: 200, headers: CHANNEL_STREAM_HEADERS });
      }),
  );

  route({
      method: 'post',
      path: '/{workspaceId}/spaces/direct',
      tags: ['channels'],
      summary: 'Open a person DM',
      description:
        'Body `{ user_ids, agents? }`. Opens the DM with exactly these people and the caller (at most 9), or reuses the one that ' +
        'exists (`created: false`; new `agents` join it). Every person must be a member of the workspace.',
      ...auth,
      request: { params: projectParams, body: { content: { 'application/json': { schema: lenientBody(ChannelDirectInputSchema.shape) } } } },
      responses: { 201: json(ChannelDirectResultSchema, 'Opened'), 200: json(ChannelDirectResultSchema, 'Reused'), ...errors(403, 404, 422) },
    },
    async (c) =>
      withCaller(c, async ({ actor, loaded }) => {
        const input = await parseBody(c, ChannelDirectInputSchema);
        const agents = input.agents?.length ? new Set(await personCallableAgents(loaded)) : new Set<string>();
        const result = await openDirect(actor, input, (name) => agents.has(name));
        return c.json(result, result.created ? 201 : 200);
      }),
  );
}
