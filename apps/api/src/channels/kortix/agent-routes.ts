/**
 * Channels v2, the agent routes (`/v1/workspaces/:workspaceId/…`, flag
 * `channels`). An agent answers a channel message from its own session and
 * posts back with `kortix messages` (apps/cli), exactly as a Slack agent posts
 * with `slack send`. Only the session's own token reaches its routes, and only
 * the conversations that woke it (agent-service.ts).
 *
 * GET    /sessions/:sessionId/channel                         the conversations the session answers in
 * POST   /sessions/:sessionId/channel/messages                post (default: the bound thread; `to_channel`: top level)
 * PATCH  /sessions/:sessionId/channel/messages/:messageId     edit its own post
 * DELETE /sessions/:sessionId/channel/messages/:messageId     delete its own post
 * PUT    /sessions/:sessionId/channel/reactions               react (`remove: true` takes it back)
 * GET    /sessions/:sessionId/channel/history                 the newest messages of a bound space
 * GET    /sessions/:sessionId/channel/thread                  a thread (default: the bound one)
 * GET    /sessions/:sessionId/channel/search?q                messages of the bound spaces
 * PUT    /sessions/:sessionId/channel/step                    the working line people see
 *
 * People (the run's channel readers):
 * POST   /channel-agent-runs/:runId/stop                      stop the run (the session's Stop)
 * POST   /channel-agent-runs/:runId/retry                     wake the agent again on the same message
 */
import { createRoute, z, type RouteConfig } from '@hono/zod-openapi';
import { ChannelAgentRunSchema, ChannelAttachmentSchema, ChannelMessageSchema, ChannelReactionSchema, CHANNEL_LIMITS } from '@kortix/api-contract';
import type { Context } from 'hono';
import type { ZodType } from 'zod';
import { requireFeatureFlag } from '../../feature-flags/gate';
import { isProjectSessionPrincipal } from '../../iam/agent-scope';
import { callerKortixSessionId } from '../../middleware/caller-session';
import { auth, errors, json, lenientBody } from '../../openapi';
import { loadProjectForUser, projectsApp } from '../../projects/surface';
import { readJsonObject } from '../../shared/http-body';
import { workspaceIdParam } from '../../shared/route-params';
import type { AppEnv } from '../../types';
import { loadReadableSpace } from './access';
import {
  type AgentBinding,
  agentHistory,
  agentSearch,
  agentStep,
  agentThread,
  bindingView,
  deleteAsAgent,
  editAsAgent,
  loadAgentBinding,
  postAsAgent,
  reactAsAgent,
  retryAgentRun,
  stopAgentRun,
} from './agent-service';
import { isChannelEmoji } from './reactions';
import { loadRun } from './runs-lifecycle';
import { ChannelError } from './types';

const sessionParams = z.object({ workspaceId: z.string(), sessionId: z.string() });
const sessionMessageParams = sessionParams.extend({ messageId: z.string() });
const runParams = z.object({ workspaceId: z.string(), runId: z.string() });

export const AgentPostInputSchema = z
  .object({
    text: z.string().min(1).max(CHANNEL_LIMITS.text_chars),
    /** Post at the top level of the bound space instead of the bound thread. */
    to_channel: z.boolean().optional(),
    /** Another thread of a bound space. */
    thread_root_id: z.string().uuid().optional(),
    /** Another bound space (the session answers in several). */
    space_id: z.string().uuid().optional(),
    attachments: z.array(ChannelAttachmentSchema).max(CHANNEL_LIMITS.attachments).optional(),
    client_id: z.string().min(1).max(CHANNEL_LIMITS.client_id_chars).optional(),
  })
  .strict();
const AgentPostResultSchema = z.object({
  message: ChannelMessageSchema,
  created: z.boolean(),
  /** The runs the post's agent mentions started. */
  woke: z.array(ChannelAgentRunSchema),
  /** Mentioned agents that did not wake: `not_callable`, `self`, `hop_limit`, `rate_limit`. */
  skipped: z.array(z.object({ agent: z.string(), reason: z.string() })),
});
const AgentEditInputSchema = z.object({ text: z.string().min(1).max(CHANNEL_LIMITS.text_chars) }).strict();
const AgentReactInputSchema = z.object({ message_id: z.string().uuid(), emoji: z.string().min(1).max(64), remove: z.boolean().optional() }).strict();
const AgentReactResultSchema = z.object({ message_id: z.string(), reactions: z.array(ChannelReactionSchema), changed: z.boolean() });
const AgentStepInputSchema = z.object({ step: z.string().min(1).max(500) }).strict();
const BindingSchema = z.object({
  session_id: z.string(),
  agent: z.string(),
  conversations: z.array(z.object({ space_id: z.string(), kind: z.string(), name: z.string(), thread_root_id: z.string().nullable() })),
});
const HistorySchema = z.object({ space_id: z.string(), messages: z.array(ChannelMessageSchema), has_more: z.boolean() });
const ThreadSchema = z.object({ space_id: z.string(), root: ChannelMessageSchema, replies: z.array(ChannelMessageSchema), has_more: z.boolean() });
const SearchSchema = z.object({ query: z.string(), messages: z.array(ChannelMessageSchema) });
const RunResultSchema = z.object({ run: ChannelAgentRunSchema });

const SESSION_ONLY = {
  error: 'Only the session itself posts here: run `kortix messages` inside the session. A person posts with POST /spaces/:spaceId/messages.',
  code: 'session_only',
} as const;

function route<R extends RouteConfig>(config: R, handler: (c: Context<AppEnv>) => Promise<Response>): void {
  projectsApp.openapi(createRoute(config), handler as never);
}

function refusal(c: Context<AppEnv>, error: unknown): Response {
  if (error instanceof ChannelError) return c.json({ error: error.message, code: error.code }, error.status);
  throw error;
}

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

/** The gate of a session route: the session's own token, the workspace, the flag, and its binding. */
async function withSession(c: Context<AppEnv>, fn: (binding: AgentBinding) => Promise<Response>): Promise<Response> {
  const sessionId = c.req.param('sessionId')!;
  if (callerKortixSessionId(c) !== sessionId) return c.json(SESSION_ONLY, 403);
  // `read`, not `session`: answering the conversation that woke the session is the
  // session's own job, like `slack send` (/turn-stream). An agent whose
  // kortix_permissions hold no `workspace.session.start` still posts back.
  const loaded = await loadProjectForUser(c, workspaceIdParam(c)!, 'read');
  if (!loaded) return c.json({ error: 'Not found' }, 404);
  const gate = requireFeatureFlag(c, loaded.row.metadata, 'channels');
  if (gate) return gate;
  try {
    return await fn(await loadAgentBinding(loaded.row.projectId, sessionId));
  } catch (error) {
    return refusal(c, error);
  }
}

/** The gate of a run route: a person who may read the run's space. */
async function withRun(c: Context<AppEnv>, fn: (input: { run: NonNullable<Awaited<ReturnType<typeof loadRun>>>; userId: string }) => Promise<Response>): Promise<Response> {
  if (isProjectSessionPrincipal(c)) return c.json({ error: 'A person stops or retries an agent run.', code: 'person_route' }, 403);
  const loaded = await loadProjectForUser(c, workspaceIdParam(c)!, 'session');
  if (!loaded) return c.json({ error: 'Not found' }, 404);
  const gate = requireFeatureFlag(c, loaded.row.metadata, 'channels');
  if (gate) return gate;
  try {
    const run = await loadRun(loaded.row.projectId, c.req.param('runId')!);
    if (!run) throw new ChannelError(404, 'run_not_found', 'Agent run not found.');
    try {
      await loadReadableSpace({ projectId: loaded.row.projectId, accountId: loaded.row.accountId, userId: loaded.userId, bound: null }, run.spaceId);
    } catch {
      throw new ChannelError(404, 'run_not_found', 'Agent run not found.');
    }
    return await fn({ run, userId: loaded.userId });
  } catch (error) {
    return refusal(c, error);
  }
}

/** Fire-and-forget: a read shows on the working line. */
function showStep(binding: AgentBinding, step: string): void {
  void agentStep(binding, step).catch(() => undefined);
}

export function registerKortixAgentRoutes(): void {
  route(
    {
      method: 'get',
      path: '/{workspaceId}/sessions/{sessionId}/channel',
      tags: ['channels'],
      summary: 'The channel conversations an agent session answers in',
      description: 'The session token only. The first conversation is where `kortix messages send` posts by default. 403 `not_bound` for a session no channel message started.',
      ...auth,
      request: { params: sessionParams },
      responses: { 200: json(BindingSchema, 'The conversations'), ...errors(403, 404) },
    },
    async (c) => withSession(c, async (binding) => c.json(bindingView(binding), 200)),
  );

  route(
    {
      method: 'post',
      path: '/{workspaceId}/sessions/{sessionId}/channel/messages',
      tags: ['channels'],
      summary: 'Post as the session’s agent',
      description:
        'Body `{ text, to_channel?, thread_root_id?, space_id?, attachments?, client_id? }`. Default destination: the bound thread (the top level of an agent DM). ' +
        '`to_channel: true` posts at the top level of the bound space. The post carries the session and the message its turn answers. ' +
        'Each `<@agent:NAME>` it mentions wakes that agent (never the author; at most 5 agent posts in one request chain; 60 runs per agent per minute).',
      ...auth,
      request: { params: sessionParams, body: { content: { 'application/json': { schema: lenientBody(AgentPostInputSchema.shape) } } } },
      responses: { 201: json(AgentPostResultSchema, 'Posted'), 200: json(AgentPostResultSchema, 'A repeat of an earlier post'), ...errors(403, 404, 409, 422) },
    },
    async (c) =>
      withSession(c, async (binding) => {
        const input = await parseBody(c, AgentPostInputSchema);
        const result = await postAsAgent(binding, {
          text: input.text,
          toChannel: input.to_channel === true,
          ...(input.thread_root_id ? { threadRootId: input.thread_root_id } : {}),
          ...(input.space_id ? { spaceId: input.space_id } : {}),
          ...(input.attachments ? { attachments: input.attachments } : {}),
          ...(input.client_id ? { clientId: input.client_id } : {}),
        });
        return c.json({ message: result.message, created: result.created, woke: result.woke.runs, skipped: result.woke.skipped }, result.created ? 201 : 200);
      }),
  );

  route(
    {
      method: 'patch',
      path: '/{workspaceId}/sessions/{sessionId}/channel/messages/{messageId}',
      tags: ['channels'],
      summary: 'Edit the agent’s own post',
      ...auth,
      request: { params: sessionMessageParams, body: { content: { 'application/json': { schema: lenientBody(AgentEditInputSchema.shape) } } } },
      responses: { 200: json(ChannelMessageSchema, 'The message after the edit'), ...errors(403, 404, 422) },
    },
    async (c) =>
      withSession(c, async (binding) => {
        const input = await parseBody(c, AgentEditInputSchema);
        return c.json(await editAsAgent(binding, c.req.param('messageId')!, input.text), 200);
      }),
  );

  route(
    {
      method: 'delete',
      path: '/{workspaceId}/sessions/{sessionId}/channel/messages/{messageId}',
      tags: ['channels'],
      summary: 'Delete the agent’s own post',
      ...auth,
      request: { params: sessionMessageParams },
      responses: { 200: json(z.object({ ok: z.literal(true) }), 'Deleted'), ...errors(403, 404) },
    },
    async (c) =>
      withSession(c, async (binding) => {
        await deleteAsAgent(binding, c.req.param('messageId')!);
        return c.json({ ok: true as const }, 200);
      }),
  );

  route(
    {
      method: 'put',
      path: '/{workspaceId}/sessions/{sessionId}/channel/reactions',
      tags: ['channels'],
      summary: 'React as the session’s agent',
      description: 'Body `{ message_id, emoji, remove? }`: a message of a space this session answers in.',
      ...auth,
      request: { params: sessionParams, body: { content: { 'application/json': { schema: lenientBody(AgentReactInputSchema.shape) } } } },
      responses: { 200: json(AgentReactResultSchema, 'The message’s reactions after the change'), ...errors(403, 404, 409, 422) },
    },
    async (c) =>
      withSession(c, async (binding) => {
        const input = await parseBody(c, AgentReactInputSchema);
        if (!isChannelEmoji(input.emoji)) throw new ChannelError(422, 'channel_invalid', 'An emoji is 1–64 characters with no space, < or >.');
        return c.json(await reactAsAgent(binding, input.message_id, input.emoji, input.remove !== true), 200);
      }),
  );

  route(
    {
      method: 'get',
      path: '/{workspaceId}/sessions/{sessionId}/channel/history',
      tags: ['channels'],
      summary: 'The newest messages where the agent answers',
      description: 'Query `space_id?` (a bound space; default the bound one), `before_seq?`, `limit?` (default 30, at most 200). Top-level messages, oldest first.',
      ...auth,
      request: { params: sessionParams, query: z.object({ space_id: z.string().optional(), before_seq: z.string().optional(), limit: z.string().optional() }) },
      responses: { 200: json(HistorySchema, 'The messages'), ...errors(403, 404, 422) },
    },
    async (c) =>
      withSession(c, async (binding) => {
        showStep(binding, 'Reading the channel');
        return c.json(
          await agentHistory(binding, { spaceId: c.req.query('space_id') || undefined, beforeSeq: intQuery(c.req.query('before_seq')), limit: intQuery(c.req.query('limit')) }),
          200,
        );
      }),
  );

  route(
    {
      method: 'get',
      path: '/{workspaceId}/sessions/{sessionId}/channel/thread',
      tags: ['channels'],
      summary: 'A thread where the agent answers',
      description: 'Query `thread_root_id?`: a thread of a bound space; default the bound thread.',
      ...auth,
      request: { params: sessionParams, query: z.object({ thread_root_id: z.string().optional() }) },
      responses: { 200: json(ThreadSchema, 'The root and its replies'), ...errors(403, 404, 422) },
    },
    async (c) =>
      withSession(c, async (binding) => {
        showStep(binding, 'Reading the thread');
        return c.json(await agentThread(binding, c.req.query('thread_root_id') || undefined), 200);
      }),
  );

  route(
    {
      method: 'get',
      path: '/{workspaceId}/sessions/{sessionId}/channel/search',
      tags: ['channels'],
      summary: 'Search where the agent answers',
      description: 'Query `q`, `limit?` (default 20, at most 50): messages of the bound spaces whose text holds `q`, newest first.',
      ...auth,
      request: { params: sessionParams, query: z.object({ q: z.string().optional(), limit: z.string().optional() }) },
      responses: { 200: json(SearchSchema, 'The messages'), ...errors(403, 404, 422) },
    },
    async (c) =>
      withSession(c, async (binding) => {
        const q = c.req.query('q') ?? '';
        showStep(binding, `Searching “${q.slice(0, 60)}”`);
        return c.json(await agentSearch(binding, q, intQuery(c.req.query('limit'))), 200);
      }),
  );

  route(
    {
      method: 'put',
      path: '/{workspaceId}/sessions/{sessionId}/channel/step',
      tags: ['channels'],
      summary: 'Set the agent’s working line',
      description: 'Body `{ step }`: the label people see under the message while the agent works ("Reading the logs"). One line, at most 120 characters kept.',
      ...auth,
      request: { params: sessionParams, body: { content: { 'application/json': { schema: lenientBody(AgentStepInputSchema.shape) } } } },
      responses: { 200: json(z.object({ runs: z.number().int() }), 'How many working runs show it'), ...errors(403, 404, 422) },
    },
    async (c) =>
      withSession(c, async (binding) => {
        const input = await parseBody(c, AgentStepInputSchema);
        return c.json(await agentStep(binding, input.step), 200);
      }),
  );

  route(
    {
      method: 'post',
      path: '/{workspaceId}/channel-agent-runs/{runId}/stop',
      tags: ['channels'],
      summary: 'Stop an agent run',
      description:
        'A person who may read the run’s channel stops it: a working run’s turn is aborted as the session’s Stop button aborts it, and the run is `stopped`. ' +
        '409 `run_finished` for a run that already ended.',
      ...auth,
      request: { params: runParams },
      responses: { 200: json(RunResultSchema, 'The run after the stop'), ...errors(403, 404, 409) },
    },
    async (c) =>
      withRun(c, async ({ run, userId }) => c.json({ run: await stopAgentRun(run, userId) }, 200)),
  );

  route(
    {
      method: 'post',
      path: '/{workspaceId}/channel-agent-runs/{runId}/retry',
      tags: ['channels'],
      summary: 'Retry an agent run',
      description:
        'A person who may read the run’s channel wakes the same agent again on the same message: a new run (201). ' +
        '409 `run_active` while the run is queued or working; 409 `message_deleted` when the message is gone.',
      ...auth,
      request: { params: runParams },
      responses: { 201: json(RunResultSchema, 'The new run'), ...errors(403, 404, 409, 422) },
    },
    async (c) =>
      withRun(c, async ({ run }) => c.json({ run: await retryAgentRun(run) }, 201)),
  );
}
