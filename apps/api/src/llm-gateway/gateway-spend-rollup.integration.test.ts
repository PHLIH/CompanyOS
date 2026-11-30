// The targeted gateway budgets read kortix.gateway_spend_rollup, a running
// total per (project, UTC day, served model, agent, trigger, source, actor,
// key) that an AFTER INSERT trigger on gateway_request_logs keeps. Against a
// real PostgreSQL with the migration applied: every targeted filter reads the
// same spend from the rollup as from the log rows; the trigger resolves agent,
// trigger and source through project_sessions with the one source rule (a
// worker inherits its parent's trigger); settling a day recomputes it; and
// checkBudget refuses with the budget's own words.
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { gatewayBudgetRules, gatewayRequestLogs, gatewaySpendRollup, gatewaySpendRollupPendingDays, projectSessions } from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';

const confirmed = Boolean(
  process.env.TEST_DATABASE_URL &&
    process.env.KORTIX_TEST_DB_CONFIRM === 'I_UNDERSTAND_THIS_DELETES_TEST_DATA' &&
    process.env.INTERNAL_KORTIX_ENV !== 'prod',
);
const withDb = confirmed ? describe : describe.skip;

const { db } = await import('../shared/db');
const { seedProject, removeSeeded } = await import('../__tests__/helpers/integration-fixtures');
const { spendFor, settleGatewaySpendRollupDay } = await import('./budget-spend');
const { checkBudget, __resetBudgetReservationsForTests, __resetSessionBudgetAttributesForTests } = await import('./budgets');

const MEMBER_A = '00000000-0000-4000-a000-0000000000aa';
const MEMBER_B = '00000000-0000-4000-a000-0000000000bb';
const KEY = '00000000-0000-4000-a000-0000000000cc';
const DAY_MS = 86_400_000;
const utcDay = (d: Date) => d.toISOString().slice(0, 10);

type Project = Awaited<ReturnType<typeof seedProject>>;

withDb('gateway_spend_rollup and targeted budgets', () => {
  const seeded: Project[] = [];
  afterAll(() => removeSeeded(seeded));
  beforeEach(() => {
    __resetBudgetReservationsForTests();
    __resetSessionBudgetAttributesForTests();
  });

  const sid = (project: Project, name: string) => `${project.project_id.slice(0, 8)}-${name}`;

  async function session(
    project: Project,
    name: string,
    row: { agent: string; initiator: 'member' | 'trigger' | 'channel' | 'api' | 'system' | null; initiatorId?: string; parent?: string },
  ) {
    await db.insert(projectSessions).values({
      sessionId: sid(project, name),
      accountId: project.account_id,
      projectId: project.project_id,
      branchName: `session/${name}`,
      agentName: row.agent,
      initiatorType: row.initiator,
      initiatorId: row.initiatorId ?? null,
      parentSessionId: row.parent ? sid(project, row.parent) : null,
    });
  }

  async function request(
    project: Project,
    row: { session?: string; actor?: string | null; key?: string | null; served?: string | null; requested?: string; provider?: string; final?: number; upstream?: number; mode?: string; ageMs?: number },
  ) {
    const requested = row.requested ?? 'kortix/kimi-k3.1-pro';
    await db.insert(gatewayRequestLogs).values({
      requestId: `req_${crypto.randomUUID()}`,
      accountId: project.account_id,
      projectId: project.project_id,
      sessionId: row.session ? sid(project, row.session) : null,
      actorUserId: row.actor === undefined ? MEMBER_A : row.actor,
      keyId: row.key ?? null,
      requestedModel: requested,
      resolvedModel: requested.replace(/^kortix\//, ''),
      provider: row.provider ?? 'kortix',
      servedModel: row.served === undefined ? requested : row.served,
      status: 200,
      ok: true,
      billingMode: row.mode ?? 'credits',
      finalCost: (row.final ?? 0).toFixed(10),
      upstreamCost: (row.upstream ?? 0).toFixed(10),
      createdAt: new Date(Date.now() - (row.ageMs ?? 60_000)),
    });
  }

  /** Sessions of every source kind and two weeks of requests. */
  async function seedWorkspace(label: string): Promise<Project> {
    const project = await seedProject(label);
    seeded.push(project);
    await session(project, 'chat', { agent: 'newsletter', initiator: 'member', initiatorId: MEMBER_A });
    await session(project, 'digest', { agent: 'default', initiator: 'trigger', initiatorId: 'daily-digest' });
    await session(project, 'worker', { agent: 'writer', initiator: 'system', parent: 'digest' });
    await session(project, 'api', { agent: 'default', initiator: 'api', initiatorId: 'sa-1' });
    await session(project, 'legacy', { agent: 'default', initiator: null });
    await request(project, { session: 'chat', final: 1.25 });
    await request(project, { session: 'chat', final: 0.5, requested: 'kortix/deepseek-v4.1-flash' });
    await request(project, { session: 'chat', final: 2, ageMs: 3 * DAY_MS });
    await request(project, { session: 'digest', final: 0.75, actor: MEMBER_B });
    await request(project, { session: 'worker', final: 0.4, actor: MEMBER_B });
    await request(project, { session: 'api', final: 0.3, ageMs: 10 * DAY_MS });
    await request(project, { session: 'legacy', final: 0.2 });
    // A gateway key outside any session, on an own key (billing none: the upstream cost counts).
    await request(project, { key: KEY, actor: null, mode: 'none', upstream: 0.6, requested: 'openai/gpt-5', provider: 'openai', served: null });
    // A fallback served another model than the one requested.
    await request(project, { session: 'chat', final: 0.1, requested: 'kortix/kimi-k3.1-pro', served: 'glm-5.3-flash' });
    return project;
  }

  const FILTERS = [
    {},
    { actor: MEMBER_B },
    { model: 'kimi-k3.1-pro' },
    { model: 'glm-5.3-flash' },
    { model: 'openai/gpt-5' },
    { agent: 'newsletter' },
    { agent: 'writer' },
    { trigger: 'daily-digest' },
    { source: 'trigger' },
    { source: 'member' },
    { source: 'api' },
    { source: 'unattributed' },
    { source: 'unknown' },
    { key: KEY },
    { agent: 'newsletter', model: 'kimi-k3.1-pro' },
  ];
  const PERIODS = ['hour', 'day', 'week', 'month', 'total'] as const;
  const queries = FILTERS.flatMap((filter) => PERIODS.map((period) => ({ period, filter })));

  test('every targeted filter reads the same spend from the rollup as from the log rows', async () => {
    const project = await seedWorkspace('rollup-parity');
    await db.delete(gatewaySpendRollupPendingDays);
    const fromRollup = await spendFor(project.project_id, queries);
    await db.insert(gatewaySpendRollupPendingDays).values({ day: utcDay(new Date()) });
    const fromLogs = await spendFor(project.project_id, queries);
    await db.delete(gatewaySpendRollupPendingDays);
    expect(fromRollup.map((v) => v.toFixed(8))).toEqual(fromLogs.map((v) => v.toFixed(8)));

    const total = (filter: object) => fromRollup[queries.findIndex((q) => q.period === 'total' && q.filter === filter)]!;
    const at = (i: number) => FILTERS[i]!;
    expect(total(at(0))).toBeCloseTo(6.1, 8); // every request
    expect(total(at(2))).toBeCloseTo(4.9, 8); // kimi, kortix/ stripped; the fallback-served row is not kimi
    expect(total(at(3))).toBeCloseTo(0.1, 8); // the served model counts, not the requested one
    expect(total(at(4))).toBeCloseTo(0.6, 8); // an own key: the upstream cost
    expect(total(at(7))).toBeCloseTo(1.15, 8); // the trigger session and the worker it spawned
    expect(total(at(8))).toBeCloseTo(1.15, 8);
    expect(total(at(10))).toBeCloseTo(0.3, 8);
    expect(total(at(11))).toBeCloseTo(0.6, 8); // no session
    expect(total(at(12))).toBeCloseTo(0.2, 8); // a session no backfill classified
    // A session budget reads that session's rows.
    const [session] = await spendFor(project.project_id, [{ period: 'total', filter: { session: sid(project, 'chat') } }]);
    expect(session).toBeCloseTo(3.85, 8);
  });

  test('the trigger writes agent, trigger and source per row, and settling a day recomputes it exactly', async () => {
    const project = await seedWorkspace('rollup-settle');
    const rows = async () =>
      (await db.select().from(gatewaySpendRollup).where(eq(gatewaySpendRollup.projectId, project.project_id)))
        .map((r) => ({ ...r, totalCost: Number(r.totalCost).toFixed(10) }))
        .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    const written = await rows();
    const worker = written.find((r) => r.agentName === 'writer');
    expect(worker).toMatchObject({ triggerSlug: 'daily-digest', source: 'trigger', model: 'kimi-k3.1-pro' });
    expect(written.find((r) => r.keyId === KEY)).toMatchObject({ agentName: '', triggerSlug: '', source: 'unattributed', model: 'openai/gpt-5' });

    const closed = utcDay(new Date(Date.now() - 3 * DAY_MS - 60_000));
    await db
      .update(gatewaySpendRollup)
      .set({ totalCost: '42' })
      .where(and(eq(gatewaySpendRollup.projectId, project.project_id), eq(gatewaySpendRollup.day, closed)));
    await db.delete(gatewaySpendRollupPendingDays);
    await db.insert(gatewaySpendRollupPendingDays).values([{ day: closed }, { day: utcDay(new Date()) }]);
    expect(await settleGatewaySpendRollupDay()).toBe(true);
    // Today is still open: it stays pending.
    expect(await settleGatewaySpendRollupDay()).toBe(false);
    expect(await rows()).toEqual(written);
    await db.delete(gatewaySpendRollupPendingDays);
  });

  test('checkBudget refuses with the budget that stopped it, in the right phase, for the right requests', async () => {
    const project = await seedWorkspace('rollup-check');
    await db.delete(gatewaySpendRollupPendingDays);
    const principal = (session: string, userId = MEMBER_A) => ({
      accountId: project.account_id,
      projectId: project.project_id,
      userId,
      sessionId: sid(project, session),
    });
    await db.insert(gatewayBudgetRules).values([
      // 1.85 spent today by the newsletter agent: used up.
      { projectId: project.project_id, scope: 'project', limitUsd: '1.5', period: 'day', action: 'block', targetAgent: 'newsletter' },
      // Each session at most 1.0 today: the trigger session spent 0.75.
      { projectId: project.project_id, scope: 'project', limitUsd: '1', period: 'day', action: 'block', per: 'session' },
      // kimi: 1.25 today, limit 1.0: refuses only once the route names kimi.
      { projectId: project.project_id, scope: 'project', limitUsd: '1', period: 'day', action: 'block', targetModel: 'kimi-k3.1-pro' },
    ]);

    const chat = await checkBudget(principal('chat'));
    expect(chat.exceeded).toBe(true);
    expect(chat.message).toBe('Agent "newsletter" budget (150 credits/day) is used up. It resets at 00:00 UTC.');

    const digest = await checkBudget(principal('digest', MEMBER_B));
    expect(digest.exceeded).toBe(false);

    // The model budget is not an admission budget; the route step decides it.
    const onKimi = await checkBudget(principal('digest', MEMBER_B), 'block', { phase: 'model', model: 'kortix/kimi-k3.1-pro' });
    expect(onKimi.exceeded).toBe(true);
    expect(onKimi.message).toBe('Model "kimi-k3.1-pro" budget (100 credits/day) is used up. It resets at 00:00 UTC.');
    const onGlm = await checkBudget(principal('digest', MEMBER_B), 'block', { phase: 'model', model: 'glm-5.3-flash' });
    expect(onGlm.exceeded).toBe(false);

    // One more request pushes the trigger session past its own 1.0.
    await request(project, { session: 'digest', final: 0.3, actor: MEMBER_B });
    const again = await checkBudget(principal('digest', MEMBER_B));
    expect(again.exceeded).toBe(true);
    expect(again.message).toBe("This session's budget (100 credits/day, each session) is used up. It resets at 00:00 UTC.");
    // Another session is its own budget.
    expect((await checkBudget(principal('api'))).exceeded).toBe(false);
  });

  test('the log trigger, the source functions and the rollup trigger are installed', async () => {
    const [row] = await db.execute<{ source: boolean; trigger: boolean; fires: boolean }>(sql`
      select to_regprocedure('kortix.gateway_session_source(text,text,text,text)') is not null as source,
             to_regprocedure('kortix.gateway_session_trigger(text,text,text,text)') is not null as trigger,
             exists (select 1 from pg_trigger where tgname = 'gateway_spend_rollup_add'
                     and tgrelid = 'kortix.gateway_request_logs'::regclass) as fires`);
    expect(row).toEqual({ source: true, trigger: true, fires: true });
  });
});
