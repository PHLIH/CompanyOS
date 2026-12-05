/**
 * Real-Postgres contract for the session browser (flag `session_browser`,
 * ./session.ts) on a Kortix-managed deployment (billing on). Only Platinum is
 * fake (`setPlatinumBrowsersFetchForTests`); the rows, the compute meter, the
 * wallet and the sweep are real.
 *
 * Proves: the flag off answers `local` and asks Platinum nothing; the first
 * launch creates one restricted-CDP browser with no profile, the workspace
 * defaults (managed residential exit, headless, idle and longest-run timeouts)
 * and opens a `browser` compute window on the session; the next launch reuses
 * it with a fresh CDP URL; a session nobody watches stays headless even when the
 * workspace picks headful; a cold start answers `session_browser_starting` and the
 * next launch picks up the same create (same Idempotency-Key); `close` deletes
 * the browser and closes its run and window with Platinum's proxy bytes; the
 * window costs what a sandbox of the same size costs; an empty wallet gets the
 * 402 a session start answers before Platinum is asked; a session that holds a
 * Browser account gets that account's browser; the sweep deletes the browser of
 * a session whose box stopped, closes one Platinum paused (idle), and deletes a
 * tagged browser no open run owns.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';

Object.assign(process.env, {
  KORTIX_BILLING_INTERNAL_ENABLED: 'true',
  STRIPE_SECRET_KEY: 'sk_test_session_browser',
  STRIPE_WEBHOOK_SECRET: 'whsec_session_browser',
  KORTIX_URL: 'http://127.0.0.1:1',
  PLATINUM_API_KEY: 'pt_test_session_browser',
  PLATINUM_API_URL: 'https://platinum.invalid',
});
process.env.API_KEY_SECRET ||= 'session-browser-test-secret-0123456789abcdef';

const { browserAccountRuns, browserAccounts, connectorConnections, connectors, creditAccounts, creditLedger, projectSessions, sandboxComputeSessions, sessionSandboxes } =
  await import('@kortix/db');
const { and, eq, isNull, sql } = await import('drizzle-orm');
const { db } = await import('../../../shared/db');
const fixtures = await import('../../../__tests__/helpers/integration-fixtures');
const { invalidateAccountBilling } = await import('../../../billing/services/billing-cache');
const { checkBillingAdmission } = await import('../../../billing/services/billing-gate');
const { calculateComputeCost, endComputeSession, startComputeSession } = await import('../../../billing/services/compute-metering');
const { kortixAgentMcpUrl } = await import('../host');
const { setPlatinumBrowsersFetchForTests } = await import('./platinum');
const { openForCaller } = await import('./accounts');
const { BROWSER_SPEC } = await import('./usage');
const { closeSessionBrowser, launchSessionBrowser, sessionBrowserLiveLink, sessionBrowserView, sweepSessionBrowsers, takeOverSessionBrowser } = await import('./session');

const USER = crypto.randomUUID();
const ON = { experimental: { session_browser: true } };
const ON_HEADFUL = { ...ON, browser_defaults: { country: 'US', settings: { display: 'headful' } } };

interface Call {
  method: string;
  path: string;
  body: Record<string, unknown>;
  key: string | null;
}
const calls: Call[] = [];
let n = 0;
let slowStarts = 0;
const byKey = new Map<string, string>();
const status = new Map<string, string>();
const tags = new Map<string, Record<string, string>>();
const created = new Map<string, Record<string, unknown>>();

setPlatinumBrowsersFetchForTests(async (url, init) => {
  const method = init?.method ?? 'GET';
  const u = new URL(url);
  const path = u.pathname;
  const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
  const key = (init?.headers as Record<string, string> | undefined)?.['Idempotency-Key'] ?? null;
  calls.push({ method, path, body, key });
  const browserId = /^\/v1\/browsers\/(brw_[^/]+)/.exec(path)?.[1];
  if (method === 'POST' && path === '/v1/browsers') {
    let id = key ? byKey.get(key) : undefined;
    if (!id) {
      n += 1;
      id = `brw_s${n}`;
      if (key) byKey.set(key, id);
      tags.set(id, body.metadata as Record<string, string>);
      created.set(id, body);
      status.set(id, 'starting');
    }
    if (slowStarts > 0) {
      slowStarts -= 1;
      return Response.json({ error: 'A create with this Idempotency-Key is still running', code: 'in_progress' }, { status: 409 });
    }
    status.set(id, 'running');
    return Response.json(
      { id, status: 'running', headful: body.headful === true, sandbox_id: `sbx_${id.slice(4)}`, cdp_url: `wss://cdp.invalid/${id}?t=create` },
      { status: 201 },
    );
  }
  if (method === 'GET' && path === '/v1/browsers') {
    const want = [...u.searchParams].filter(([k]) => k.startsWith('metadata[')).map(([k, v]) => [k.slice(9, -1), v] as const);
    const rows = [...tags]
      .filter(([, m]) => want.every(([k, v]) => m[k] === v))
      .map(([id, metadata]) => ({ id, status: status.get(id) ?? 'deleted', metadata, created_at: '2026-01-01T00:00:00Z' }));
    return Response.json({ rows, total: rows.length });
  }
  if (method === 'POST' && browserId && path.endsWith('/cdp-url')) return Response.json({ cdp_url: `wss://cdp.invalid/${browserId}?t=fresh`, expires_at: '2026-12-05T13:00:00Z' });
  if (method === 'POST' && browserId && path.endsWith('/save-profile')) return Response.json({ cookie_count: 2, origins: ['https://www.example.com'] });
  if (method === 'POST' && browserId && path.endsWith('/live-url')) return Response.json({ id: 'lvl_1', url: `https://live.invalid/#${browserId}-${body.mode}`, expires_at: '2026-12-05T13:00:00Z' });
  if (method === 'GET' && browserId) {
    const s = status.get(browserId);
    if (!s) return Response.json({ error: 'not found', code: 'not_found' }, { status: 404 });
    const c = created.get(browserId) ?? {};
    return Response.json({ id: browserId, status: s, headful: c.headful === true, proxy: c.proxy ?? null, sandbox_id: `sbx_${browserId.slice(4)}`, usage: { running_seconds: 600, residential_bytes: 2_097_152 }, handoff: null });
  }
  if (method === 'DELETE' && browserId) {
    status.set(browserId, 'deleted');
    return Response.json({ id: browserId, status: 'deleted' });
  }
  return Response.json({ error: `unexpected ${method} ${path}` }, { status: 500 });
});

let project: import('../../../__tests__/helpers/integration-fixtures').SeededProject;
let attended: string;
let unattended: string;

async function seedBox(sessionId: string, boxStatus: 'active' | 'stopped') {
  await db.insert(sessionSandboxes).values({ sandboxId: crypto.randomUUID(), sessionId, accountId: project.account_id, projectId: project.project_id, provider: 'platinum', status: boxStatus });
}

function launch(sessionId: string, metadata: unknown = ON, mayUseAccount = async (_connectionId: string) => true) {
  return launchSessionBrowser({ projectId: project.project_id, accountId: project.account_id, sessionId, userId: USER, projectMetadata: metadata, mayUseAccount });
}

async function openRun(sessionId: string) {
  const [run] = await db
    .select()
    .from(browserAccountRuns)
    .where(and(eq(browserAccountRuns.sessionId, sessionId), eq(browserAccountRuns.purpose, 'session'), isNull(browserAccountRuns.closedAt)));
  return run ?? null;
}

async function balance(): Promise<number> {
  const [row] = await db.select({ balance: creditAccounts.balance }).from(creditAccounts).where(eq(creditAccounts.accountId, project.account_id));
  return Number(row!.balance);
}

beforeAll(async () => {
  project = await fixtures.seedProject(`session-browser-${crypto.randomUUID().slice(0, 8)}`, { metadata: ON });
  await db.insert(creditAccounts).values({ accountId: project.account_id, tier: 'free', balance: '10', nonExpiringCredits: '10' });
  attended = await fixtures.seedSession(project, USER);
  unattended = await fixtures.seedSession(project, USER);
  await db.update(projectSessions).set({ origin: 'trigger', initiatorType: 'trigger' }).where(eq(projectSessions.sessionId, unattended));
  await seedBox(attended, 'active');
  await seedBox(unattended, 'active');
});

afterAll(async () => {
  setPlatinumBrowsersFetchForTests(null);
  await db.delete(sandboxComputeSessions).where(eq(sandboxComputeSessions.accountId, project.account_id));
  await db.delete(browserAccountRuns).where(eq(browserAccountRuns.accountId, project.account_id));
  await db.delete(browserAccounts).where(eq(browserAccounts.accountId, project.account_id));
  await db.delete(sessionSandboxes).where(eq(sessionSandboxes.accountId, project.account_id));
  await db.delete(creditLedger).where(eq(creditLedger.accountId, project.account_id));
  await db.delete(creditAccounts).where(eq(creditAccounts.accountId, project.account_id));
  await fixtures.removeSeeded([project]);
});

test('flag off: the in-sandbox Chromium, and Platinum is never asked', async () => {
  const before = calls.length;
  expect(await launch(attended, { experimental: { session_browser: false } })).toMatchObject({ kind: 'local', reason: 'flag_off' });
  expect(calls.length).toBe(before);
  expect(await openRun(attended)).toBeNull();
});

test('first launch: one restricted browser with the workspace defaults, metered as a browser on the session', async () => {
  const answer = await launch(attended);
  expect(answer).toMatchObject({ kind: 'cloud', browser: 'session', account: null, headful: false, cdp_url: 'wss://cdp.invalid/brw_s1?t=create' });
  const create = calls.find((c) => c.method === 'POST' && c.path === '/v1/browsers')!;
  expect(create.body).toMatchObject({
    cdp_access: 'restricted',
    headful: false,
    proxy: { type: 'managed', country: 'US' },
    fingerprint: { country: 'US' },
    idle_timeout_minutes: 10,
    max_duration_minutes: 240,
    on_expire: 'delete',
    metadata: { kortix_purpose: 'session', kortix_session: attended },
  });
  expect(create.body.profile_id).toBeUndefined();
  const run = await openRun(attended);
  expect(run).toMatchObject({ purpose: 'session', browserAccountId: null, platinumBrowserId: 'brw_s1', platinumSandboxId: 'sbx_s1', userId: USER });
  expect(create.key).toBe(`kortix-session-browser-${run!.runId}`);
  const [window] = await db.select().from(sandboxComputeSessions).where(eq(sandboxComputeSessions.sandboxId, run!.runId));
  expect(window).toMatchObject({ workloadType: 'browser', sessionId: attended, state: 'active', cpuCores: 2, memoryGb: 2, diskGb: 10 });
});

test('the next launch reuses the browser with a fresh CDP URL', async () => {
  const creates = calls.filter((c) => c.method === 'POST' && c.path === '/v1/browsers').length;
  expect(await launch(attended)).toMatchObject({ kind: 'cloud', cdp_url: 'wss://cdp.invalid/brw_s1?t=fresh' });
  expect(calls.filter((c) => c.method === 'POST' && c.path === '/v1/browsers').length).toBe(creates);
  expect(await sessionBrowserView({ projectId: project.project_id, sessionId: attended, projectMetadata: ON })).toMatchObject({
    kind: 'session',
    state: 'running',
    headful: false,
    country: 'US',
    proxy: 'managed',
  });
});

test('a session nobody watches stays headless even when the workspace picks headful', async () => {
  expect(await launch(unattended, ON_HEADFUL)).toMatchObject({ kind: 'cloud', headful: false });
  expect(created.get('brw_s2')).toMatchObject({ headful: false });
});

test('a cold start: `starting`, then the next launch picks up the same create', async () => {
  const sessionId = await fixtures.seedSession(project, USER);
  await seedBox(sessionId, 'active');
  slowStarts = 1;
  const first = await launch(sessionId).catch((e) => e);
  expect(first).toMatchObject({ status: 409, code: 'session_browser_starting' });
  const pending = await openRun(sessionId);
  expect(pending).toMatchObject({ platinumBrowserId: null });
  const second = await launch(sessionId);
  expect(second).toMatchObject({ kind: 'cloud', browser: 'session' });
  const keys = calls.filter((c) => c.method === 'POST' && c.path === '/v1/browsers' && c.key?.endsWith(pending!.runId));
  expect(keys).toHaveLength(2);
  expect((await openRun(sessionId))!.runId).toBe(pending!.runId);
});

test('agent-browser close deletes the browser and closes its run and window with the proxy bytes', async () => {
  const run = (await openRun(attended))!;
  expect(await closeSessionBrowser({ projectId: project.project_id, sessionId: attended, userId: USER, runId: run.runId })).toEqual({ closed: true });
  expect(status.get('brw_s1')).toBe('deleted');
  const [closed] = await db.select().from(browserAccountRuns).where(eq(browserAccountRuns.runId, run.runId));
  expect(closed).toMatchObject({ closeReason: 'closed', proxyBytes: 2_097_152 });
  const [window] = await db.select().from(sandboxComputeSessions).where(eq(sandboxComputeSessions.sandboxId, run.runId));
  expect(window!.state).not.toBe('active');
  // Another session's run is not this session's to close.
  const other = (await openRun(unattended))!;
  expect(await closeSessionBrowser({ projectId: project.project_id, sessionId: attended, userId: USER, runId: other.runId })).toEqual({ closed: false });
});

test('a session browser open 10 minutes costs what a sandbox of its size costs for 10 minutes', async () => {
  await launch(attended);
  const run = (await openRun(attended))!;
  const back = new Date(Date.now() - 10 * 60_000).toISOString();
  await db.update(sandboxComputeSessions).set({ startedAt: back, lastBilledAt: back }).where(and(eq(sandboxComputeSessions.sandboxId, run.runId), sql`${sandboxComputeSessions.endedAt} IS NULL`));
  const sandboxId = crypto.randomUUID();
  await startComputeSession({ sandboxId, accountId: project.account_id, sessionId: attended, actorUserId: USER, provider: 'platinum', spec: BROWSER_SPEC, workloadType: 'session' });
  await db.update(sandboxComputeSessions).set({ startedAt: back, lastBilledAt: back }).where(eq(sandboxComputeSessions.sandboxId, sandboxId));
  const before = await balance();
  await closeSessionBrowser({ projectId: project.project_id, sessionId: attended, userId: USER, runId: run.runId });
  await endComputeSession(sandboxId);
  const [browserWindow] = await db.select().from(sandboxComputeSessions).where(eq(sandboxComputeSessions.sandboxId, run.runId));
  const [sandboxWindow] = await db.select().from(sandboxComputeSessions).where(eq(sandboxComputeSessions.sandboxId, sandboxId));
  expect(Number(browserWindow!.costUsd)).toBeCloseTo(calculateComputeCost(BROWSER_SPEC, 600), 3);
  expect(Number(browserWindow!.costUsd)).toBeCloseTo(Number(sandboxWindow!.costUsd), 4);
  expect(before - (await balance())).toBeCloseTo(Number(browserWindow!.costUsd) + Number(sandboxWindow!.costUsd), 4);
});

test('the sweep: a stopped box deletes its browser, a paused (idle) browser goes, a stray tagged browser is deleted', async () => {
  // Stopped box.
  await launch(attended);
  const live = (await openRun(attended))!;
  await db.update(sessionSandboxes).set({ status: 'stopped' }).where(eq(sessionSandboxes.sessionId, attended));
  // Idle: Platinum paused the unattended session's browser.
  const idle = (await openRun(unattended))!;
  status.set(idle.platinumBrowserId!, 'paused');
  // A stray: a session browser Platinum holds that no open run owns.
  tags.set('brw_stray', { kortix_purpose: 'session', kortix_run: crypto.randomUUID() });
  status.set('brw_stray', 'running');

  const result = await sweepSessionBrowsers();
  expect(result.errors).toBe(0);
  expect(status.get(live.platinumBrowserId!)).toBe('deleted');
  expect((await db.select().from(browserAccountRuns).where(eq(browserAccountRuns.runId, live.runId)))[0]).toMatchObject({ closeReason: 'session_ended' });
  expect(status.get(idle.platinumBrowserId!)).toBe('deleted');
  expect((await db.select().from(browserAccountRuns).where(eq(browserAccountRuns.runId, idle.runId)))[0]).toMatchObject({ closeReason: 'browser_paused' });
  expect(status.get('brw_stray')).toBe('deleted');
  await db.update(sessionSandboxes).set({ status: 'active' }).where(eq(sessionSandboxes.sessionId, attended));
});

test('a session that holds a Browser account browses in that account’s browser', async () => {
  const connectorId = crypto.randomUUID();
  await db.insert(connectors).values({
    connectorId,
    accountId: project.account_id,
    projectId: project.project_id,
    slug: 'kortix-browser',
    name: 'Browser',
    providerType: 'mcp',
    config: { url: kortixAgentMcpUrl('browser'), auth: { type: 'bearer' } },
  });
  const connectionId = crypto.randomUUID();
  await db.insert(connectorConnections).values({
    connectionId,
    accountId: project.account_id,
    projectId: project.project_id,
    connectorId,
    label: 'Shop (demo@example.test)',
    status: 'active',
    ownerType: 'project',
    isDefault: true,
  });
  await db.insert(browserAccounts).values({
    connectionId,
    accountId: project.account_id,
    projectId: project.project_id,
    connectorId,
    siteOrigin: 'https://www.example.com',
    startUrl: 'https://www.example.com/login',
    country: 'DE',
    state: 'connected',
    platinumProfileId: 'bpf_shop',
    leaseKind: 'agent',
    leaseHolder: `session:${attended}`,
    leaseExpiresAt: new Date(Date.now() + 30 * 60_000),
  });
  // Held but not open: the launch never opens an account itself (only the connector's `open`, through the gateway, does).
  const creates = () => calls.filter((c) => c.method === 'POST' && c.path === '/v1/browsers').length;
  const before = creates();
  expect(await launch(attended).catch((e) => e)).toMatchObject({ status: 409, code: 'session_browser_account_not_open' });
  expect(creates()).toBe(before);
  const opened = await openForCaller({ projectId: project.project_id, connectionId, caller: { sessionId: attended, userId: USER } });
  const create = calls.filter((c) => c.method === 'POST' && c.path === '/v1/browsers').at(-1)!;
  expect(create.body).toMatchObject({ profile_id: 'bpf_shop', cdp_access: 'restricted', proxy: { type: 'managed', country: 'DE' } });
  const [lease] = await db.select({ end: browserAccounts.leaseExpiresAt }).from(browserAccounts).where(eq(browserAccounts.connectionId, connectionId));
  const answer = await launch(attended);
  expect(answer).toMatchObject({ kind: 'cloud', browser: 'account', account: 'Shop (demo@example.test)' });
  expect((answer as { cdp_url: string }).cdp_url).not.toBe(opened.cdp_url);
  expect(creates()).toBe(before + 1);
  // A session that may no longer use the account (its grant revoked): its own browser, never the account's.
  const revoked = await launch(attended, ON, async () => false);
  expect(revoked).toMatchObject({ kind: 'cloud', browser: 'session', account: null });
  await closeSessionBrowser({ projectId: project.project_id, sessionId: attended, userId: USER, runId: (revoked as { run_id: string }).run_id });
  // The launch does not extend the lease the connector granted.
  const [after] = await db.select({ end: browserAccounts.leaseExpiresAt }).from(browserAccounts).where(eq(browserAccounts.connectionId, connectionId));
  expect(after!.end!.getTime()).toBe(lease!.end!.getTime());
  // The session's own browser is not kept beside it.
  expect(await openRun(attended)).toBeNull();
  expect(await sessionBrowserView({ projectId: project.project_id, sessionId: attended, projectMetadata: ON })).toMatchObject({
    kind: 'account',
    account: 'Shop (demo@example.test)',
  });
  // A person who may not use the account sees no browser and gets no link, whatever they may do with the session.
  const asked: string[] = [];
  const nobody = async (id: string) => (asked.push(id), false);
  const owner = async (id: string) => id === connectionId;
  expect(await sessionBrowserView({ projectId: project.project_id, sessionId: attended, projectMetadata: ON, mayUseAccount: nobody })).toBeNull();
  const scope = { projectId: project.project_id, sessionId: attended, mayUseAccount: nobody };
  expect(await sessionBrowserLiveLink({ ...scope, mode: 'view' }).catch((e) => e)).toMatchObject({ status: 409, code: 'session_browser_none' });
  expect(await takeOverSessionBrowser({ ...scope, personName: null }).catch((e) => e)).toMatchObject({ status: 409, code: 'session_browser_none' });
  expect(asked).toEqual([connectionId, connectionId, connectionId]);
  expect(calls.some((c) => c.path.endsWith('/live-url') || c.path.endsWith('/handoff'))).toBe(false);
  expect(await sessionBrowserLiveLink({ projectId: project.project_id, sessionId: attended, mode: 'view', mayUseAccount: owner })).toMatchObject({ url: expect.stringContaining('-view') });
});

test('an empty wallet: the 402 a session start answers, before Platinum is asked', async () => {
  await db.update(creditAccounts).set({ balance: '0', nonExpiringCredits: '0', expiringCredits: '0' }).where(eq(creditAccounts.accountId, project.account_id));
  invalidateAccountBilling(project.account_id);
  const gate = await checkBillingAdmission(project.account_id);
  expect(gate.ok).toBe(false);
  const blocked = gate as Extract<typeof gate, { ok: false }>;
  const before = calls.length;
  const refused = await launch(unattended).catch((e) => e);
  expect(refused).toMatchObject({
    status: 402,
    code: blocked.reason,
    message: blocked.message,
    details: { balance: blocked.balance, billing_state: blocked.billingState, account_id: project.account_id },
  });
  expect(calls.length).toBe(before);
});
