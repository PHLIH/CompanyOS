/**
 * Real-Postgres contract for the Browser connector, the agent half through the
 * real connector gateway (`handleCall(makeDbGatewayDeps(...))` → egress → the
 * in-process `agent.mcp.kortix.com/browser` server), the person half through
 * the service the routes call. Platinum is a fake transport
 * (`setPlatinumBrowsersFetchForTests`); the rows, the lease SQL, the per-call
 * token, the compute meter, the invariant sweep and the browser sweep are real.
 *
 * Proves: connect saves only a browser that holds a sign-in, and a first
 * connect that is cancelled leaves nothing; open makes a restricted-CDP browser
 * on the account's sealed profile with the account's settings (managed exit in
 * its country, display, OS, idle timeout, hard stop from its longest lease), hands
 * the CDP URL back only under caller_only, and opens a `browser` compute window
 * for the session; one browser per account; report_signed_out; close saves,
 * deletes, closes the run (with Platinum's proxy bytes) and the window; the
 * compute invariant counts a browser window as healthy only while its run is
 * open and closes it when the run closed; the proxy charge feed finds the
 * workspace by the browser's sandbox; the flag off refuses every call; a forged
 * Bearer is 401; a settings change applies at the next open and reports an
 * identity change, a custom proxy's credentials live in a connector-only project
 * secret that is read at open and removed with the proxy; the sweep ends an
 * expired lease (saving first, resuming a browser an idle timeout paused),
 * stamps a running browser alive, stops the compute window of an idle-paused
 * browser and reopens it when it runs again, frees an account whose browser
 * Platinum deleted, and deletes a removed account's profile.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';

process.env.PLATINUM_API_URL = 'https://platinum.invalid';
process.env.PLATINUM_API_KEY = 'pt_test_browsers';
process.env.API_KEY_SECRET ||= 'browser-accounts-test-secret-0123456789abcdef';

const { accounts, browserAccountRuns, browserAccounts, connectorActions, connectorConnections, connectors, projectSecrets, projectSessions, projects, sandboxComputeSessions } =
  await import('@kortix/db');
const { and, eq, isNull } = await import('drizzle-orm');
const { db } = await import('../../../shared/db');
const { makeDbGatewayDeps } = await import('../../db-deps-gateway');
const { handleCall } = await import('../../gateway');
const { normalizeMcp } = await import('../../normalize');
const { kortixAgentTools, toolListing } = await import('../catalog');
const { kortixAgentMcpUrl } = await import('../host');
const { dispatchKortixAgentMcp } = await import('../server');
const { ensureKortixAgentAccount } = await import('../provision');
const platinumModule = await import('./platinum');
const { setPlatinumBrowsersFetchForTests } = platinumModule;
const { sweepBrowserAccounts } = await import('./sweep');
const { cancelConnect, completeConnect, deleteBrowserAccount, getBrowserAccountView, startConnect, updateBrowserAccountSettings } = await import('./accounts');
const { decryptProjectSecret } = await import('../../../projects/surface');
const { countBillingInvariantViolations, countStaleLivenessWindows, reconcileOrphanComputeSessions } = await import(
  '../../../billing/services/compute-invariant-sweep'
);
const { residentialProxyChargeDeps } = await import('../../../billing/services/residential-proxy-charges');

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const CONNECTOR = crypto.randomUUID();
const CONNECTION = crypto.randomUUID();
const OWNER = crypto.randomUUID();
const SESSION_A = crypto.randomUUID();
const SESSION_B = crypto.randomUUID();

interface PlatinumCall {
  method: string;
  path: string;
  body: Record<string, unknown>;
}
const calls: PlatinumCall[] = [];
let browsers = 0;
let profiles = 0;
let savedCookies = 4;
/** Creates that answer `409 in_progress` before they land (a cold start). */
let slowStarts = 0;
/** Idempotency-Key → the browser it created. */
const byKey = new Map<string, string>();
/** Every browser's metadata, for the metadata listing. */
const tags = new Map<string, Record<string, string>>();
/** GET answers: a browser id → its status, or 404 when absent. */
const browserStatus = new Map<string, string>();

/** Pages Kortix opened over CDP before handing out a live view: [browser, url]. */
const pagesOpened: Array<[string, string]> = [];
platinumModule.setOpenPageForTests(async (cdpUrl, url) => {
  pagesOpened.push([/brw_[^/?]+/.exec(cdpUrl)?.[0] ?? cdpUrl, url]);
});

setPlatinumBrowsersFetchForTests(async (url, init) => {
  const method = init?.method ?? 'GET';
  const path = new URL(url).pathname;
  const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
  calls.push({ method, path, body });
  const browserId = /^\/v1\/browsers\/(brw_[^/]+)/.exec(path)?.[1];
  if (method === 'POST' && path === '/v1/browsers/profiles') {
    profiles += 1;
    return Response.json({ id: `bpf_new${profiles}` }, { status: 201 });
  }
  if (method === 'GET' && path === '/v1/browsers') {
    const want = [...new URL(url).searchParams].filter(([k]) => k.startsWith('metadata[')).map(([k, v]) => [k.slice(9, -1), v] as const);
    const rows = [...tags].filter(([, m]) => want.every(([k, v]) => m[k] === v)).map(([id]) => ({ id, status: browserStatus.get(id) ?? 'deleted' }));
    return Response.json({ rows, total: rows.length });
  }
  if (method === 'POST' && path === '/v1/browsers') {
    const key = (init?.headers as Record<string, string>)['Idempotency-Key']!;
    let id = byKey.get(key);
    if (!id) {
      browsers += 1;
      id = `brw_${browsers}`;
      byKey.set(key, id);
      tags.set(id, body.metadata as Record<string, string>);
      browserStatus.set(id, 'starting');
    }
    if (slowStarts > 0) {
      slowStarts -= 1;
      return Response.json({ error: 'A create with this Idempotency-Key is still running', code: 'in_progress' }, { status: 409 });
    }
    browserStatus.set(id, 'running');
    const n = id.slice(4);
    // A sign-in browser answers no CDP URL here, so the test opens no WebSocket.
    const purpose = (body.metadata as Record<string, string> | undefined)?.kortix_purpose;
    return Response.json(
      {
        id,
        status: 'running',
        sandbox_id: `sbx_${n}`,
        ...(purpose === 'agent' ? { cdp_url: `wss://cdp.invalid/${id}?t=secret${n}`, cdp_url_expires_at: '2026-12-05T12:00:00Z' } : {}),
      },
      { status: 201 },
    );
  }
  if (method === 'GET' && path === '/v1/regions') return Response.json([{ region: 'eu-west', label: 'EU West' }, { region: 'us-east', label: 'US East' }]);
  if (method === 'POST' && browserId && path.endsWith('/resume')) {
    if (browserStatus.get(browserId) !== 'paused') return Response.json({ error: 'browser is not paused', code: 'browser_not_paused' }, { status: 409 });
    browserStatus.set(browserId, 'running');
    return Response.json({ id: browserId, status: 'running' });
  }
  if (method === 'POST' && browserId && path.endsWith('/cdp-url')) return Response.json({ cdp_url: `wss://cdp.invalid/${browserId}?t=fresh`, expires_at: '2026-12-05T12:30:00Z' });
  if (method === 'POST' && browserId && path.endsWith('/live-url')) {
    return Response.json({ id: 'lvl_1', url: `https://live.invalid/#${browserId}-control`, expires_at: '2026-12-05T12:30:00Z' }, { status: 201 });
  }
  if (method === 'POST' && browserId && path.endsWith('/save-profile')) return Response.json({ cookie_count: savedCookies, origins: ['https://www.example.com'] });
  if (method === 'GET' && browserId) {
    const status = browserStatus.get(browserId);
    if (!status) return Response.json({ error: 'not found', code: 'not_found' }, { status: 404 });
    return Response.json({ id: browserId, status, sandbox_id: `sbx_${browserId.slice(4)}`, usage: { running_seconds: 60, residential_bytes: 1_048_576 } });
  }
  if (method === 'DELETE' && browserId) {
    browserStatus.delete(browserId);
    return Response.json({ id: browserId, status: 'deleted' });
  }
  if (method === 'DELETE' && path.startsWith('/v1/browsers/profiles/')) return Response.json({ id: path.split('/').pop(), deleted: true });
  return Response.json({ error: `unexpected ${method} ${path}` }, { status: 500 });
});

type Output = Record<string, unknown>;

async function call(sessionId: string | null, actionPath: string, args: Record<string, unknown> = {}) {
  const principal = {
    userId: OWNER,
    accountId: ACCOUNT,
    projectId: PROJECT,
    sessionId,
    subject: { userId: OWNER, groupIds: [] },
    agentGrant: null,
    requestedConnectorAccount: CONNECTION,
  };
  return handleCall(makeDbGatewayDeps(principal as never), {
    projectId: PROJECT,
    accountId: ACCOUNT,
    subject: { userId: OWNER, groupIds: [] },
    sessionId,
    connectorSlug: 'kortix-browser',
    actionPath,
    args,
  });
}

const output = (result: Awaited<ReturnType<typeof call>>): Output => {
  if (result.status !== 'ok' || (result as { upstreamError?: string }).upstreamError) throw new Error(`expected ok, got ${JSON.stringify(result)}`);
  return (result as { output?: unknown; data?: unknown }).output as Output;
};

/** A tool refusal: the in-process server answers MCP `isError`, which the gateway reports as `upstreamError`. */
const refusal = (result: Awaited<ReturnType<typeof call>>): string => {
  const text = (result as { upstreamError?: string }).upstreamError;
  if (!text) throw new Error(`expected a tool refusal, got ${JSON.stringify(result)}`);
  return text;
};

async function accountRow(connectionId = CONNECTION) {
  const [row] = await db.select().from(browserAccounts).where(eq(browserAccounts.connectionId, connectionId));
  return row;
}

async function runOf(browserId: string) {
  const [run] = await db.select().from(browserAccountRuns).where(eq(browserAccountRuns.platinumBrowserId, browserId));
  return run;
}

async function windowOf(runId: string) {
  const [row] = await db.select().from(sandboxComputeSessions).where(eq(sandboxComputeSessions.sandboxId, runId));
  return row;
}

async function setFlag(on: boolean) {
  await db.update(projects).set({ metadata: { experimental: { browser_accounts: on } } }).where(eq(projects.projectId, PROJECT));
}

async function addAccount(connectionId: string, label: string, state: 'connecting' | 'connected', profileId: string | null) {
  await db.insert(connectorConnections).values({
    connectionId,
    accountId: ACCOUNT,
    projectId: PROJECT,
    connectorId: CONNECTOR,
    label,
    ownerType: 'project',
    isDefault: connectionId === CONNECTION,
  });
  if (state === 'connected') await ensureKortixAgentAccount({ projectId: PROJECT, connectorId: CONNECTOR, connectionId, service: 'browser' });
  await db.insert(browserAccounts).values({
    connectionId,
    accountId: ACCOUNT,
    projectId: PROJECT,
    connectorId: CONNECTOR,
    siteOrigin: 'https://www.example.com',
    startUrl: 'https://www.example.com/login',
    country: 'DE',
    // The main account's own settings: every open must carry them.
    settings: connectionId === CONNECTION ? { display: 'headless', os: 'windows', idle_minutes: 15, max_minutes: 90 } : {},
    state,
    platinumProfileId: profileId,
  });
}

beforeAll(async () => {
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'browser-connector-contract' });
  await db.insert(projects).values({
    projectId: PROJECT,
    accountId: ACCOUNT,
    name: 'browser-connector-contract',
    repoUrl: 'https://example.test/browser-connector-contract.git',
    metadata: { experimental: { browser_accounts: true } },
  });
  // Two private sessions of the owner: each is a lease holder of its own.
  for (const sessionId of [SESSION_A, SESSION_B]) {
    await db.insert(projectSessions).values({
      sessionId,
      accountId: ACCOUNT,
      projectId: PROJECT,
      branchName: sessionId,
      agentName: 'kortix',
      status: 'stopped',
      createdBy: OWNER,
      visibility: 'private',
    });
  }
  await db.insert(connectors).values({
    connectorId: CONNECTOR,
    accountId: ACCOUNT,
    projectId: PROJECT,
    slug: 'kortix-browser',
    name: 'Browser',
    providerType: 'mcp',
    config: { url: kortixAgentMcpUrl('browser'), auth: { type: 'bearer' } },
  });
  for (const action of normalizeMcp(kortixAgentTools('browser').map(toolListing) as never[])) {
    await db.insert(connectorActions).values({
      connectorId: CONNECTOR,
      path: action.path,
      name: action.name,
      description: action.description,
      inputSchema: action.inputSchema as Record<string, unknown>,
      risk: action.risk,
      binding: action.binding as Record<string, unknown>,
    });
  }
  await addAccount(CONNECTION, 'Example (demo@example.test)', 'connected', 'bpf_test');
});

afterAll(async () => {
  platinumModule.setOpenPageForTests(null);
  setPlatinumBrowsersFetchForTests(null);
  await db.delete(sandboxComputeSessions).where(eq(sandboxComputeSessions.accountId, ACCOUNT));
  await db.delete(browserAccountRuns).where(eq(browserAccountRuns.accountId, ACCOUNT));
  await db.delete(browserAccounts).where(eq(browserAccounts.accountId, ACCOUNT));
  await db.delete(projects).where(eq(projects.projectId, PROJECT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
});

test('connect: Done with no cookie keeps the window open; with a sign-in it saves, closes and connects', async () => {
  const pending = crypto.randomUUID();
  await addAccount(pending, 'Pending (demo2@example.test)', 'connecting', null);
  // A cold start: the first answer is `starting`, the next one picks up the same browser.
  slowStarts = 1;
  expect(await startConnect({ projectId: PROJECT, connectionId: pending, userId: OWNER })).toEqual({ status: 'starting', retry_after_ms: 3_000 });
  const key = (await accountRow(pending))!.pendingBrowserKey;
  expect(key).toMatch(/^kortix-connect-/);
  const before = browsers;
  const link = await startConnect({ projectId: PROJECT, connectionId: pending, userId: OWNER });
  expect(link).toMatchObject({ status: 'ready', live_url: expect.stringMatching(/^https:\/\/live\.invalid\/#brw_\d+-control$/) });
  expect(browsers).toBe(before);
  expect((await accountRow(pending))!.pendingBrowserKey).toBeNull();
  const browserId = (await accountRow(pending))!.platinumBrowserId!;
  expect(calls.find((c) => c.method === 'POST' && c.path === '/v1/browsers/profiles')?.body).toMatchObject({ exportable: false });
  expect(calls.find((c) => c.path === `/v1/browsers/${browserId}/live-url`)?.body).toEqual({ mode: 'control', ttl_seconds: 1200 });
  // The live view opens on the sign-in page: Kortix navigated the browser there first (a control link has no address bar).
  expect(pagesOpened).toContainEqual([browserId, 'https://www.example.com/login']);
  const linkCall = calls.findIndex((c) => c.path === `/v1/browsers/${browserId}/live-url`);
  expect(linkCall).toBeGreaterThan(calls.findIndex((c) => c.path === `/v1/browsers/${browserId}/cdp-url`));
  const run = (await runOf(browserId))!;
  expect(run).toMatchObject({ purpose: 'connect', userId: OWNER, sessionId: null, closedAt: null });
  expect(await windowOf(run.runId)).toMatchObject({ workloadType: 'browser', state: 'active', actorUserId: OWNER, cpuCores: 2, memoryGb: 2, diskGb: 10 });

  savedCookies = 0;
  await expect(completeConnect({ projectId: PROJECT, connectionId: pending, userId: OWNER })).rejects.toMatchObject({ status: 422, code: 'browser_account_not_signed_in' });
  expect((await accountRow(pending))!.platinumBrowserId).toBe(browserId);

  savedCookies = 4;
  const done = await completeConnect({ projectId: PROJECT, connectionId: pending, userId: OWNER });
  expect(done.account).toMatchObject({ state: 'connected', in_use: null, usage: { proxy_bytes: 1_048_576 } });
  expect(JSON.stringify(done)).not.toContain('bpf_');
  expect(calls.some((c) => c.method === 'DELETE' && c.path === `/v1/browsers/${browserId}`)).toBe(true);
  expect(await runOf(browserId)).toMatchObject({ closeReason: 'connected', proxyBytes: 1_048_576 });
  expect((await windowOf(run.runId))?.endedAt).not.toBeNull();

  // Disconnect deletes the profile and revokes the account.
  await deleteBrowserAccount({ projectId: PROJECT, connectionId: pending });
  expect(calls.some((c) => c.method === 'DELETE' && c.path === '/v1/browsers/profiles/bpf_new1')).toBe(true);
  expect(await accountRow(pending)).toBeUndefined();
});

test('an agent open that outlives a cold start answers browser_account_starting, then the same browser', async () => {
  slowStarts = 1;
  expect(refusal(await call(SESSION_A, 'open'))).toContain('browser_account_starting');
  const before = browsers;
  expect(output(await call(SESSION_A, 'open')).reused).toBe(false);
  expect(browsers).toBe(before);
  output(await call(SESSION_A, 'close', { save: false }));
});

test('a create nobody waited for is found by its tags and deleted with the lease', async () => {
  slowStarts = 1;
  expect(refusal(await call(SESSION_A, 'open'))).toContain('browser_account_starting');
  const stray = `brw_${browsers}`;
  expect(browserStatus.get(stray)).toBe('starting');
  // The session never came back: its lease runs out.
  await db.update(browserAccounts).set({ leaseExpiresAt: new Date(Date.now() - 1_000) }).where(eq(browserAccounts.connectionId, CONNECTION));
  expect((await sweepBrowserAccounts()).leasesEnded).toBe(1);
  expect(browserStatus.has(stray)).toBe(false);
  expect(await accountRow()).toMatchObject({ pendingBrowserKey: null, leaseHolder: null, platinumBrowserId: null });
});

test('a sign-in window asked twice at once (a dialog mounted twice) opens one browser, and Done saves the one the person used', async () => {
  const twice = crypto.randomUUID();
  await addAccount(twice, 'Twice (demo4@example.test)', 'connected', 'bpf_twice');
  const answers = await Promise.all([
    startConnect({ projectId: PROJECT, connectionId: twice, userId: OWNER }),
    startConnect({ projectId: PROJECT, connectionId: twice, userId: OWNER }),
  ]);
  const row = (await accountRow(twice))!;
  const browserId = row.platinumBrowserId!;
  // Platinum was asked for one browser for this account (one Idempotency-Key), never two.
  expect([...tags].filter(([, m]) => m.kortix_browser_account === row.browserAccountId).map(([id]) => id)).toEqual([browserId]);
  // Every answer is this one browser's window (or still starting, asking again for it).
  for (const answer of answers) if (answer.status === 'ready') expect(answer.live_url).toContain(`#${browserId}-`);
  expect(await db.select().from(browserAccountRuns).where(eq(browserAccountRuns.platinumBrowserId, browserId))).toHaveLength(1);
  await cancelConnect({ projectId: PROJECT, connectionId: twice, userId: OWNER });
  expect(browserStatus.has(browserId)).toBe(false);
});

test('a first connect that is cancelled leaves no account and no profile', async () => {
  const pending = crypto.randomUUID();
  await addAccount(pending, 'Cancelled (demo3@example.test)', 'connecting', null);
  await startConnect({ projectId: PROJECT, connectionId: pending, userId: OWNER });
  const browserId = (await accountRow(pending))!.platinumBrowserId!;
  expect(await cancelConnect({ projectId: PROJECT, connectionId: pending, userId: OWNER })).toEqual({ account: null });
  expect(calls.some((c) => c.method === 'DELETE' && c.path === `/v1/browsers/${browserId}`)).toBe(true);
  expect(calls.some((c) => c.method === 'DELETE' && c.path === `/v1/browsers/profiles/bpf_new${profiles}`)).toBe(true);
  expect(await accountRow(pending)).toBeUndefined();
  expect(calls.some((c) => c.path.endsWith('/save-profile') && c.path.includes(browserId))).toBe(false);
});

test('open: a restricted-CDP browser on the sealed profile, the CDP URL only under caller_only, a browser compute window for the session', async () => {
  const before = browsers;
  const out = output(await call(SESSION_A, 'open'));
  const browserId = `brw_${before + 1}`;
  const create = calls.filter((c) => c.method === 'POST' && c.path === '/v1/browsers').at(-1)!;
  expect(create.body).toMatchObject({
    profile_id: 'bpf_test',
    cdp_access: 'restricted',
    proxy: { type: 'managed', country: 'DE' },
    fingerprint: { country: 'DE', platform: 'windows' },
    headful: false,
    idle_timeout_minutes: 15,
    max_duration_minutes: 100,
    on_expire: 'delete',
    metadata: { kortix_project: PROJECT, kortix_session: SESSION_A, kortix_purpose: 'agent' },
  });
  expect((out.caller_only as Output).cdp_url).toBe(`wss://cdp.invalid/${browserId}?t=secret${before + 1}`);
  const { caller_only: _secret, ...visible } = out;
  expect(JSON.stringify(visible)).not.toContain('t=secret');
  expect(visible).toMatchObject({ account: 'Example (demo@example.test)', site: 'https://www.example.com', state: 'connected', reused: false });
  expect(await accountRow()).toMatchObject({ leaseKind: 'agent', leaseHolder: `session:${SESSION_A}`, platinumBrowserId: browserId });
  const run = (await runOf(browserId))!;
  expect(run).toMatchObject({ sessionId: SESSION_A, purpose: 'agent', platinumSandboxId: `sbx_${before + 1}`, closedAt: null });
  expect(await windowOf(run.runId)).toMatchObject({ workloadType: 'browser', state: 'active', sessionId: SESSION_A, provider: 'platinum' });
  // The billing invariant reads an open run as a live box: no violation, nothing to close.
  expect(await countBillingInvariantViolations()).toBe(0);
  expect((await reconcileOrphanComputeSessions()).closed).toBe(0);
  // The proxy charge feed finds the workspace and the session by the browser's sandbox.
  expect(await residentialProxyChargeDeps.box(`sbx_${before + 1}`)).toEqual({ accountId: ACCOUNT, sessionId: SESSION_A });
});

test('one browser per account: another session is refused; the holder gets its browser back with a fresh URL', async () => {
  const before = browsers;
  expect(refusal(await call(SESSION_B, 'open'))).toContain('browser_account_busy');
  const again = output(await call(SESSION_A, 'open', { minutes: 90 }));
  expect(again.reused).toBe(true);
  expect((again.caller_only as Output).cdp_url).toBe(`wss://cdp.invalid/brw_${before}?t=fresh`);
  expect(browsers).toBe(before);
  expect(output(await call(SESSION_A, 'status')).open).toMatchObject({ by_you: true });
});

test('report_signed_out marks the account signed out and names the page for the person', async () => {
  const out = output(await call(SESSION_A, 'report_signed_out', { note: 'redirected to /login' }));
  expect(out).toMatchObject({ state: 'signed_out' });
  expect(String(out.person_url)).toContain(`browser_account=${CONNECTION}`);
  expect(await accountRow()).toMatchObject({ state: 'signed_out', stateReason: 'redirected to /login' });
});

test('close saves into the profile, deletes the browser, ends the lease, and closes the run and its compute window', async () => {
  const browserId = (await accountRow())!.platinumBrowserId!;
  const out = output(await call(SESSION_A, 'close'));
  expect(out).toMatchObject({ closed: true, saved: { cookie_count: 4 } });
  const saveAt = calls.findIndex((c) => c.path === `/v1/browsers/${browserId}/save-profile`);
  const deleteAt = calls.findIndex((c) => c.method === 'DELETE' && c.path === `/v1/browsers/${browserId}`);
  expect(saveAt).toBeGreaterThanOrEqual(0);
  expect(deleteAt).toBeGreaterThan(saveAt);
  expect(await accountRow()).toMatchObject({ leaseHolder: null, leaseExpiresAt: null, platinumBrowserId: null });
  const run = (await runOf(browserId))!;
  expect(run).toMatchObject({ closeReason: 'closed', proxyBytes: 1_048_576 });
  expect(await windowOf(run.runId)).toMatchObject({ state: 'finalized' });
  // Closing again is a no-op.
  expect(output(await call(SESSION_A, 'close')).closed).toBe(false);
  // The account shows every closed run's proxy bytes, as Platinum reported them.
  const runs = await db.select().from(browserAccountRuns).where(eq(browserAccountRuns.browserAccountId, (await accountRow())!.browserAccountId));
  const view = await getBrowserAccountView(PROJECT, CONNECTION, OWNER);
  expect(view.usage.proxy_bytes).toBe(runs.reduce((sum, r) => sum + (r.proxyBytes ?? 0), 0));
  expect(view.usage.proxy_bytes).toBeGreaterThanOrEqual(1_048_576);
  expect(view.usage.seconds).toBeGreaterThanOrEqual(0);
});

test('settings: a change applies at the next open, and a changed country on a signed-in account is reported', async () => {
  await db.update(browserAccounts).set({ lastSavedAt: new Date() }).where(eq(browserAccounts.connectionId, CONNECTION));
  const changed = await updateBrowserAccountSettings({
    projectId: PROJECT,
    connectionId: CONNECTION,
    userId: OWNER,
    settings: { country: 'FR', display: 'headful', region: 'eu-west', locale: 'fr-BE' },
    euBoundary: false,
  });
  expect(changed).toMatchObject({ identity_changed: ['country'], applies: 'next_open' });
  expect(changed.account.settings).toMatchObject({ country: 'FR', display: 'headful', os: 'windows', region: 'eu-west', locale: 'fr-BE', idle_minutes: 15, max_minutes: 90 });
  expect(await accountRow()).toMatchObject({ country: 'FR' });
  // Refused server-side, with the field named; the stored settings stay.
  await expect(updateBrowserAccountSettings({ projectId: PROJECT, connectionId: CONNECTION, userId: OWNER, settings: { region: 'mars-1' }, euBoundary: false })).rejects.toMatchObject({
    status: 400,
    code: 'browser_account_settings_invalid',
    details: { field: 'region' },
  });
  await expect(updateBrowserAccountSettings({ projectId: PROJECT, connectionId: CONNECTION, userId: OWNER, settings: { country: 'US' }, euBoundary: true })).rejects.toMatchObject({
    status: 403,
    code: 'data_boundary',
  });
  output(await call(SESSION_A, 'open'));
  const create = calls.filter((c) => c.method === 'POST' && c.path === '/v1/browsers').at(-1)!;
  expect(create.body).toMatchObject({
    proxy: { type: 'managed', country: 'FR' },
    fingerprint: { country: 'FR', platform: 'windows', locale: 'fr-BE' },
    headful: true,
    region: 'eu-west',
  });
  output(await call(SESSION_A, 'close'));
});

test('settings: a custom proxy is a connector-only project secret, read at open, removed with the proxy', async () => {
  const changed = await updateBrowserAccountSettings({
    projectId: PROJECT,
    connectionId: CONNECTION,
    userId: OWNER,
    settings: { proxy: 'custom', custom_proxy: { server: 'socks5://proxy.example.com:1080', username: 'demo', password: 'synthetic-proxy-pw' } },
    euBoundary: false,
  });
  expect(changed.identity_changed).toEqual(['proxy']);
  const secret = changed.account.settings.custom_proxy!.secret;
  expect(secret).toMatch(/^BROWSER_PROXY_[0-9A-F]{12}$/);
  expect(changed.account.settings.custom_proxy!.server).toBe('socks5://proxy.example.com:1080');
  // The row and the view hold no credential.
  expect(JSON.stringify(await accountRow())).not.toContain('synthetic-proxy-pw');
  expect(JSON.stringify(changed.account)).not.toContain('synthetic-proxy-pw');
  const [row] = await db.select().from(projectSecrets).where(and(eq(projectSecrets.projectId, PROJECT), eq(projectSecrets.identifier, secret)));
  expect(row).toMatchObject({ scope: 'connector', consumer: 'connector', strategy: 'broker', strategyLocked: true, ownerUserId: null });
  expect(JSON.parse(decryptProjectSecret(PROJECT, row!.valueEnc))).toEqual({ server: 'socks5://proxy.example.com:1080', username: 'demo', password: 'synthetic-proxy-pw' });

  output(await call(SESSION_A, 'open'));
  const create = calls.filter((c) => c.method === 'POST' && c.path === '/v1/browsers').at(-1)!;
  expect(create.body.proxy).toEqual({ type: 'custom', server: 'socks5://proxy.example.com:1080', username: 'demo', password: 'synthetic-proxy-pw', country: 'FR' });
  output(await call(SESSION_A, 'close'));

  // Another field: the stored proxy stays. Leaving custom removes the secret.
  expect((await updateBrowserAccountSettings({ projectId: PROJECT, connectionId: CONNECTION, userId: OWNER, settings: { os: 'mac' }, euBoundary: false })).identity_changed).toEqual(['os']);
  await updateBrowserAccountSettings({ projectId: PROJECT, connectionId: CONNECTION, userId: OWNER, settings: { proxy: 'managed', country: 'DE', os: 'windows', display: 'headless', region: null, locale: null }, euBoundary: false });
  expect(await db.select().from(projectSecrets).where(and(eq(projectSecrets.projectId, PROJECT), eq(projectSecrets.identifier, secret)))).toEqual([]);
  await db.update(browserAccounts).set({ lastSavedAt: null }).where(eq(browserAccounts.connectionId, CONNECTION));
});

test('a browser window whose run closed without its meter is closed by the invariant sweep', async () => {
  await db.update(browserAccounts).set({ state: 'connected', stateReason: null }).where(eq(browserAccounts.connectionId, CONNECTION));
  output(await call(SESSION_A, 'open'));
  const browserId = (await accountRow())!.platinumBrowserId!;
  const run = (await runOf(browserId))!;
  // A crash between closing the run and closing its window.
  await db.update(browserAccountRuns).set({ closedAt: new Date() }).where(eq(browserAccountRuns.runId, run.runId));
  expect(await countBillingInvariantViolations()).toBe(1);
  expect((await reconcileOrphanComputeSessions()).closed).toBe(1);
  expect((await windowOf(run.runId))?.endedAt).not.toBeNull();
  expect(await countBillingInvariantViolations()).toBe(0);
  // Back to a clean account for the next tests.
  await db.update(browserAccountRuns).set({ closedAt: null }).where(eq(browserAccountRuns.runId, run.runId));
  output(await call(SESSION_A, 'close', { save: false }));
});

test('the flag off refuses every tool, naming the feature', async () => {
  await setFlag(false);
  try {
    expect(refusal(await call(SESSION_A, 'open'))).toContain('not enabled');
  } finally {
    await setFlag(true);
  }
});

test('the in-process server answers only a gateway token', async () => {
  const res = await dispatchKortixAgentMcp(
    new Request(kortixAgentMcpUrl('browser'), {
      method: 'POST',
      headers: { authorization: 'Bearer forged', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'open', arguments: {} } }),
    }),
  );
  expect(res.status).toBe(401);
});

test('the sweep: a running browser is stamped alive; one Platinum deleted frees the account', async () => {
  output(await call(SESSION_A, 'open'));
  const browserId = (await accountRow())!.platinumBrowserId!;
  const run = (await runOf(browserId))!;
  const first = await sweepBrowserAccounts();
  expect(first.browsersAlive).toBe(1);
  const stamped = (await windowOf(run.runId))!.metadata as Record<string, unknown>;
  expect(typeof stamped.lastAliveAt).toBe('string');
  expect(await countStaleLivenessWindows()).toBe(0);

  // Platinum deleted it at its hard stop.
  browserStatus.delete(browserId);
  const second = await sweepBrowserAccounts();
  expect(second.browsersGone).toBe(1);
  expect(await accountRow()).toMatchObject({ leaseHolder: null, platinumBrowserId: null });
  expect(await runOf(browserId)).toMatchObject({ closeReason: 'browser_gone' });
  expect((await windowOf(run.runId))?.endedAt).not.toBeNull();
});

test('the sweep: an idle-paused agent browser keeps its lease and run, its compute stops, and reopens when it runs again', async () => {
  output(await call(SESSION_A, 'open'));
  const browserId = (await accountRow())!.platinumBrowserId!;
  const run = (await runOf(browserId))!;
  browserStatus.set(browserId, 'paused');
  const paused = await sweepBrowserAccounts();
  expect(paused.browsersPaused).toBe(1);
  expect(await accountRow()).toMatchObject({ leaseHolder: `session:${SESSION_A}`, platinumBrowserId: browserId });
  expect(await runOf(browserId)).toMatchObject({ closedAt: null });
  expect(await windowOf(run.runId)).toMatchObject({ state: 'stopped' });
  // The agent connects again: Platinum resumes it, the next tick opens a window again.
  browserStatus.set(browserId, 'running');
  const running = await sweepBrowserAccounts();
  expect(running.browsersAlive).toBe(1);
  const windows = await db.select().from(sandboxComputeSessions).where(eq(sandboxComputeSessions.sandboxId, run.runId));
  expect(windows.map((w) => w.state).sort()).toEqual(['active', 'stopped']);

  // The lease ends while the idle timeout has it paused: resumed, saved, then deleted.
  browserStatus.set(browserId, 'paused');
  await db.update(browserAccounts).set({ leaseExpiresAt: new Date(Date.now() - 1_000) }).where(eq(browserAccounts.connectionId, CONNECTION));
  const ended = await sweepBrowserAccounts();
  expect(ended.leasesEnded).toBe(1);
  const resumeAt = calls.findIndex((c) => c.path === `/v1/browsers/${browserId}/resume`);
  const saveAt = calls.findIndex((c, i) => i > resumeAt && c.path === `/v1/browsers/${browserId}/save-profile`);
  expect(resumeAt).toBeGreaterThanOrEqual(0);
  expect(saveAt).toBeGreaterThan(resumeAt);
  expect(await accountRow()).toMatchObject({ leaseHolder: null, platinumBrowserId: null });
  expect((await db.select().from(sandboxComputeSessions).where(and(eq(sandboxComputeSessions.sandboxId, run.runId), isNull(sandboxComputeSessions.endedAt)))).length).toBe(0);
});

test('the sweep saves and ends an expired agent lease, then deletes a removed account’s profile', async () => {
  const browserId = 'brw_expired_lease';
  browserStatus.set(browserId, 'running');
  await db
    .update(browserAccounts)
    .set({ leaseKind: 'agent', leaseHolder: `session:${SESSION_B}`, leaseExpiresAt: new Date(Date.now() - 60_000), platinumBrowserId: browserId })
    .where(eq(browserAccounts.connectionId, CONNECTION));
  await db.insert(browserAccountRuns).values({ browserAccountId: (await accountRow())!.browserAccountId, accountId: ACCOUNT, projectId: PROJECT, sessionId: SESSION_B, purpose: 'agent', platinumBrowserId: browserId });
  const first = await sweepBrowserAccounts();
  expect(first.leasesEnded).toBe(1);
  const saveAt = calls.findIndex((c) => c.path === `/v1/browsers/${browserId}/save-profile`);
  const deleteAt = calls.findIndex((c) => c.method === 'DELETE' && c.path === `/v1/browsers/${browserId}`);
  expect(saveAt).toBeGreaterThanOrEqual(0);
  expect(deleteAt).toBeGreaterThan(saveAt);
  expect(await accountRow()).toMatchObject({ leaseHolder: null, platinumBrowserId: null });
  const open = await db.select().from(browserAccountRuns).where(and(eq(browserAccountRuns.accountId, ACCOUNT), isNull(browserAccountRuns.closedAt)));
  expect(open.length).toBe(0);

  await db.update(connectorConnections).set({ status: 'revoked' }).where(eq(connectorConnections.connectionId, CONNECTION));
  const second = await sweepBrowserAccounts();
  expect(second.accountsRemoved).toBe(1);
  expect(calls.some((c) => c.method === 'DELETE' && c.path === '/v1/browsers/profiles/bpf_test')).toBe(true);
  expect(await accountRow()).toBeUndefined();
});
