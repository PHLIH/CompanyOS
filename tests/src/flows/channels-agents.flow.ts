/**
 * Channels v2, the agent bridge — how a channel message reaches an agent's own
 * session, and how the agent posts back. Spec: tests/spec/end-to-end.md § 7a4
 * (CHAG-*). Source of truth: apps/api/src/channels/kortix/bridge*.ts, port.ts,
 * runs-lifecycle.ts, agent-service.ts, agent-routes.ts.
 *
 * The local profile runs no sandbox. CHAG-1 drives the wake through the real
 * routes and the durable queue and reads what it left behind. CHAG-2 seeds what
 * a woken session leaves behind (the session, its `chat_threads` binding, its
 * run) and speaks the daemon's turn relay with the session's own credential.
 */
import { randomUUID } from 'node:crypto';
import { flow, flowMeta } from '../core/flow';
import { waitFor } from '../core/poll';
import { openWorld } from '../fixtures/agent-principals';
import { withTurnSession } from '../fixtures/turn-end';

const SPACES = '/v1/workspaces/:projectId/spaces';
const POST = '/v1/workspaces/:projectId/spaces/:spaceId/messages';
const THREAD = '/v1/workspaces/:projectId/spaces/:spaceId/messages/:messageId/thread';
const STOP = '/v1/workspaces/:projectId/channel-agent-runs/:runId/stop';
const RETRY = '/v1/workspaces/:projectId/channel-agent-runs/:runId/retry';
const SESSION = '/v1/workspaces/:projectId/sessions/:sessionId/channel';
const TURN_STREAM = '/v1/projects/:projectId/turn-stream';

interface RunRow {
  run_id: string;
  state: string;
  step: string | null;
  error: string | null;
  session_id: string | null;
  agent_name: string;
  thread_root_id: string | null;
}

flow(
  'CHAG-1',
  flowMeta(
    'spaces',
    [
      'POST /v1/workspaces/:projectId/spaces/:spaceId/messages',
      'POST /v1/workspaces/:projectId/channel-agent-runs/:runId/stop',
      'POST /v1/workspaces/:projectId/channel-agent-runs/:runId/retry',
    ],
    { timeoutMs: 180_000 },
  ),
  async (ctx) => {
    const { project, world } = await openWorld(ctx, { manifest: 'channel-agents', features: ['channels'] });
    const params = { projectId: project.id };
    const runsOf = async (messageId: string) =>
      (await world.db.query<RunRow>('SELECT * FROM kortix.channel_agent_runs WHERE trigger_message_id = $1 ORDER BY created_at', [messageId])).rows;
    const post = async (spaceId: string, text: string, threadRootId?: string) => {
      const r = await world.owner.post(POST, { text, client_id: randomUUID(), ...(threadRootId ? { thread_root_id: threadRootId } : {}) }, { params: { ...params, spaceId } });
      r.status(201);
      return r.json<{ message: { message_id: string } }>().message.message_id;
    };
    try {
      const general = (await world.owner.get(SPACES, { params })).status(200).json<{ spaces: Array<{ space_id: string; is_default: boolean }> }>().spaces.find((s) => s.is_default)!.space_id;

      let mentioned = '';
      await ctx.step('a person @mentions a `mode: primary` agent → 201, one queued run of that agent, and the agent puts 👀 on the message', async () => {
        mentioned = await post(general, '<@agent:kortix> what is 2+2? reply in this thread');
        const runs = await waitFor(() => runsOf(mentioned), { until: (rows) => rows.length === 1, timeoutMs: 15_000, intervalMs: 250, description: 'the run row' });
        if (runs[0]!.agent_name !== 'kortix' || runs[0]!.thread_root_id !== mentioned) throw new Error(`run ${JSON.stringify(runs[0])}`);
        const events = await world.db.query<{ type: string; payload: Record<string, unknown> }>(
          `SELECT type, payload FROM kortix.channel_events WHERE project_id = $1 AND type IN ('agent_run.updated', 'reaction.added') ORDER BY event_id`,
          [project.id],
        );
        const first = events.rows.find((e) => e.type === 'agent_run.updated')?.payload.run as { state?: string } | undefined;
        if (first?.state !== 'queued') throw new Error(`first agent_run.updated state ${first?.state}, want queued`);
        const eyes = events.rows.find((e) => e.type === 'reaction.added' && e.payload.message_id === mentioned && e.payload.emoji === '👀' && e.payload.agent_name === 'kortix');
        if (!eyes) throw new Error('no 👀 from kortix on the message');
      });

      await ctx.step('the mention joins the agent to the channel', async () => {
        const row = (await world.db.query<{ agents: string[] }>('SELECT agents FROM kortix.project_spaces WHERE space_id = $1', [general])).rows[0];
        if (!row?.agents.includes('kortix')) throw new Error(`channel agents ${JSON.stringify(row?.agents)}`);
      });

      await ctx.step('a plain message, and a mention of an agent people do not call, wake nobody', async () => {
        const plain = await post(general, 'just people talking');
        const ghost = await post(general, '<@agent:ghost> are you there?');
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        if ((await runsOf(plain)).length !== 0 || (await runsOf(ghost)).length !== 0) throw new Error('a run started for a message that addresses no callable agent');
      });

      await ctx.step('with no sandbox the wake ends: the run gets a session or fails with a reason, never stays silent', async () => {
        const [run] = await waitFor(() => runsOf(mentioned), {
          until: (rows) => !!rows[0] && (rows[0].session_id !== null || rows[0].state === 'failed'),
          timeoutMs: 90_000,
          intervalMs: 500,
          description: 'the wake routed',
        });
        if (run!.state === 'failed' && !run!.error) throw new Error('a failed run carries no error');
      });

      await ctx.step('a non-member cannot stop or retry the run → 404', async () => {
        const [run] = await runsOf(mentioned);
        (await ctx.client.as(ctx.P.NONMEMBER).post(STOP, {}, { params: { ...params, runId: run!.run_id } })).status([403, 404]);
        (await ctx.client.as(ctx.P.NONMEMBER).post(RETRY, {}, { params: { ...params, runId: run!.run_id } })).status([403, 404]);
      });

      await ctx.step('Stop ends an active run (or 409 run_finished); Retry of an ended run starts a new run on the same message', async () => {
        const [run] = await runsOf(mentioned);
        const stop = await world.owner.post(STOP, {}, { params: { ...params, runId: run!.run_id } });
        if (stop.statusCode === 200) stop.body().has('$.run.state', 'stopped');
        else stop.status(409).body().has('$.code', 'run_finished');
        const retry = await world.owner.post(RETRY, {}, { params: { ...params, runId: run!.run_id } });
        retry.status(201).body().has('$.run.agent_name', 'kortix').has('$.run.trigger_message_id', mentioned);
        (await world.owner.post(RETRY, {}, { params: { ...params, runId: run!.run_id } })).status([201, 409]);
        const again = retry.json<{ run: { run_id: string } }>().run.run_id;
        const stopAgain = await world.owner.post(STOP, {}, { params: { ...params, runId: again } });
        stopAgain.status([200, 409]);
        (await world.owner.post(RETRY, {}, { params: { ...params, runId: again } })).status([201, 409]);
      });
    } finally {
      await world.close();
    }
  },
);

flow(
  'CHAG-2',
  flowMeta(
    'spaces',
    [
      'GET /v1/workspaces/:projectId/sessions/:sessionId/channel',
      'POST /v1/workspaces/:projectId/sessions/:sessionId/channel/messages',
      'PUT /v1/workspaces/:projectId/sessions/:sessionId/channel/reactions',
      'PUT /v1/workspaces/:projectId/sessions/:sessionId/channel/step',
      'GET /v1/workspaces/:projectId/sessions/:sessionId/channel/thread',
      'GET /v1/workspaces/:projectId/sessions/:sessionId/channel/history',
      'GET /v1/workspaces/:projectId/sessions/:sessionId/channel/search',
      'PATCH /v1/workspaces/:projectId/sessions/:sessionId/channel/messages/:messageId',
      'DELETE /v1/workspaces/:projectId/sessions/:sessionId/channel/messages/:messageId',
      'POST /v1/projects/:projectId/turn-stream',
    ],
    { timeoutMs: 180_000 },
  ),
  async (ctx) => {
    const { project, world } = await openWorld(ctx, { manifest: 'channel-agent-session', features: ['channels'] });
    const params = { projectId: project.id };
    try {
      const spaces = (await world.owner.get(SPACES, { params })).status(200).json<{ spaces: Array<{ space_id: string; is_default: boolean }> }>().spaces;
      const general = spaces.find((s) => s.is_default)!.space_id;
      const rootRes = await world.owner.post(POST, { text: 'Weekly numbers are in the sheet.', client_id: randomUUID() }, { params: { ...params, spaceId: general } });
      const root = rootRes.status(201).json<{ message: { message_id: string } }>().message.message_id;

      await withTurnSession(
        ctx,
        {
          projectId: project.id,
          accountId: world.accountId,
          creator: ctx.P.OWNER,
          metadata: { source: 'kortix_channel', kortix_channel: { space_id: general, thread_root_id: root, agent: 'kortix' } },
        },
        async (turn, db) => {
          const sessionParams = { ...params, sessionId: turn.sessionId };
          // What the bridge leaves behind for a woken session: its thread binding and its queued run.
          await db.query(
            `INSERT INTO kortix.chat_threads (project_id, platform, workspace_id, thread_id, session_id) VALUES ($1, 'kortix', $2, $3, $4)`,
            [project.id, general, `${root}:kortix`, turn.sessionId],
          );
          const insertRun = async (trigger: string) =>
            (
              await db.query<{ run_id: string }>(
                `INSERT INTO kortix.channel_agent_runs (project_id, space_id, thread_root_id, agent_name, session_id, trigger_message_id, state)
                 VALUES ($1, $2, $3, 'kortix', $4, $5, 'queued') RETURNING run_id`,
                [project.id, general, root, turn.sessionId, trigger],
              )
            ).rows[0]!.run_id;
          const runState = async (runId: string) =>
            (await db.query<RunRow>('SELECT * FROM kortix.channel_agent_runs WHERE run_id = $1', [runId])).rows[0]!;
          const replies = async () =>
            (await world.owner.get(THREAD, { params: { ...params, spaceId: general, messageId: root } }))
              .status(200)
              .json<{ replies: Array<{ message_id: string; text: string; author_agent_name: string | null; session_id: string | null; request_message_id: string | null }> }>().replies;
          const relay = (body: Record<string, unknown>) =>
            turn.sandbox.post(TURN_STREAM, { session_id: turn.sessionId, runtime_session_id: 'ses_root', ...body }, { params });

          const firstRun = await insertRun(root);

          await ctx.step('a person’s token on the session routes → 403 session_only; another session’s → 403', async () => {
            (await world.owner.post(`${SESSION}/messages`, { text: 'hi' }, { params: sessionParams })).status(403).body().has('$.code', 'session_only');
            (await turn.sandbox.get(SESSION, { params: { ...params, sessionId: randomUUID() } })).status(403).body().has('$.code', 'session_only');
          });

          await ctx.step('the turn begins (turn_begin relay) → the run works, step "Thinking"', async () => {
            await turn.startTurn('msg_1', ctx.P.OWNER.userId!);
            (await relay({ kind: 'turn_begin', turn_message_id: 'msg_1' })).status(200);
            const run = await waitFor(() => runState(firstRun), { until: (r) => r.state === 'working', timeoutMs: 10_000, intervalMs: 200, description: 'run working' });
            if (run.step !== 'Thinking') throw new Error(`step ${run.step}`);
          });

          await ctx.step('the session reads its binding, sets its working line, reads the thread, the channel and a search', async () => {
            (await turn.sandbox.get(SESSION, { params: sessionParams })).status(200).body().has('$.agent', 'kortix').has('$.conversations[0].thread_root_id', root);
            (await turn.sandbox.put(`${SESSION}/step`, { step: 'Adding up the numbers' }, { params: sessionParams })).status(200).body().has('$.runs', 1);
            if ((await runState(firstRun)).step !== 'Adding up the numbers') throw new Error('step not set');
            (await turn.sandbox.get(`${SESSION}/thread`, { params: sessionParams })).status(200).body().has('$.root.message_id', root);
            (await turn.sandbox.get(`${SESSION}/history`, { params: sessionParams })).status(200).body().has('$.space_id', general);
            (await turn.sandbox.get(`${SESSION}/search`, { params: sessionParams, query: { q: 'weekly numbers' } })).status(200).body().has('$.messages[0].message_id', root);
          });

          let answer = '';
          await ctx.step('`kortix messages send` → 201: a reply in the bound thread, by the agent, from the session, answering the trigger; a self-mention wakes nobody', async () => {
            const sent = await turn.sandbox.post(`${SESSION}/messages`, { text: '2 + 2 = 4. <@agent:kortix>' }, { params: sessionParams });
            sent
              .status(201)
              .body()
              .has('$.message.thread_root_id', root)
              .has('$.message.author_kind', 'agent')
              .has('$.message.author_agent_name', 'kortix')
              .has('$.message.session_id', turn.sessionId)
              .has('$.message.request_message_id', root)
              .has('$.skipped[0].reason', 'self');
            answer = sent.json<{ message: { message_id: string } }>().message.message_id;
          });

          await ctx.step('the agent reacts, edits and the thread shows its post', async () => {
            (await turn.sandbox.put(`${SESSION}/reactions`, { message_id: root, emoji: '✅' }, { params: sessionParams })).status(200).body().has('$.changed', true);
            (await turn.sandbox.patch(`${SESSION}/messages/:messageId`, { text: '2 + 2 = 4.' }, { params: { ...sessionParams, messageId: answer } })).status(200).body().has('$.text', '2 + 2 = 4.');
            const list = await replies();
            if (list.length !== 1 || list[0]!.message_id !== answer) throw new Error(`replies ${JSON.stringify(list)}`);
          });

          await ctx.step('a space the session does not answer in → 403 not_bound', async () => {
            const other = await world.owner.post(SPACES, { name: `other-${randomUUID().slice(0, 6)}` }, { params });
            const otherId = other.status([200, 201]).json<{ space_id: string }>().space_id;
            (await turn.sandbox.post(`${SESSION}/messages`, { text: 'x', space_id: otherId }, { params: sessionParams })).status(403).body().has('$.code', 'not_bound');
          });

          await ctx.step('the turn ends with text after a send → the run is done, 👀 off, and no second post', async () => {
            (await relay({ kind: 'end', status: 'idle', turn_message_id: 'msg_1', text: '2 + 2 = 4.' })).status(200);
            const run = await waitFor(() => runState(firstRun), { until: (r) => r.state === 'done', timeoutMs: 10_000, intervalMs: 200, description: 'run done' });
            if (run.step !== null) throw new Error('a done run keeps its step');
            if ((await replies()).length !== 1) throw new Error('the turn end posted a second reply');
          });

          await ctx.step('a turn that ends with no send → its final text is posted in the thread (the fallback), answering its trigger', async () => {
            // A reply that names only an agent people do not call wakes nobody, so this flow seeds the run itself.
            const follow = await world.owner.post(POST, { text: '<@agent:ghost> and 3+3?', client_id: randomUUID(), thread_root_id: root }, { params: { ...params, spaceId: general } });
            const trigger = follow.status(201).json<{ message: { message_id: string } }>().message.message_id;
            const secondRun = await insertRun(trigger);
            await turn.startTurn('msg_2', ctx.P.OWNER.userId!);
            (await relay({ kind: 'turn_begin', turn_message_id: 'msg_2' })).status(200);
            await waitFor(() => runState(secondRun), { until: (r) => r.state === 'working', timeoutMs: 10_000, intervalMs: 200, description: 'second run working' });
            (await relay({ kind: 'end', status: 'idle', turn_message_id: 'msg_2', text: '3 + 3 = 6.' })).status(200);
            const posted = await waitFor(replies, { until: (list) => list.some((m) => m.text === '3 + 3 = 6.'), timeoutMs: 10_000, intervalMs: 250, description: 'the fallback post' });
            const fallback = posted.find((m) => m.text === '3 + 3 = 6.')!;
            if (fallback.author_agent_name !== 'kortix' || fallback.session_id !== turn.sessionId || fallback.request_message_id !== trigger) {
              throw new Error(`fallback ${JSON.stringify(fallback)}`);
            }
            await waitFor(() => runState(secondRun), { until: (r) => r.state === 'done', timeoutMs: 10_000, intervalMs: 200, description: 'second run done' });
          });

          await ctx.step('the agent deletes its own post', async () => {
            (await turn.sandbox.del(`${SESSION}/messages/:messageId`, { params: { ...sessionParams, messageId: answer } })).status(200);
            if ((await replies()).some((m) => m.message_id === answer)) throw new Error('the deleted post is still in the thread');
          });

          await db.query('DELETE FROM kortix.chat_threads WHERE session_id = $1', [turn.sessionId]);
        },
      );
    } finally {
      await world.close();
    }
  },
);
