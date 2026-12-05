/**
 * The session browser: an agent session browses in a Platinum browser instead
 * of the Chromium baked into its sandbox (workspace flag `session_browser`).
 *
 *   box     boots with AGENT_BROWSER_PROVIDER=kortix (projects/lib/feature-flag-env.ts);
 *           every agent-browser command launches through `kortix secrets browser-plugin`
 *           (apps/cli/src/commands/browser-provider.ts), which calls {@link launchSessionBrowser}
 *   person  watches the browser live in the session's Cloud browser panel and takes control
 *           ({@link sessionBrowserLiveLink}, {@link takeOverSessionBrowser}, {@link releaseSessionBrowser})
 *   worker  {@link sweepSessionBrowsers}: a browser goes when its session ends or idles
 *
 * Which browser a session gets, in this order:
 *   1. The Browser account whose lease this session holds (the connector's `open`
 *      granted it, through the gateway's grant and audience rules): the session
 *      browser IS that account's open browser. The launch never opens, binds or
 *      extends a lease; its CDP URL ends with the lease.
 *   2. The session's own browser: created on the first launch with the workspace's
 *      browser defaults ({@link readWorkspaceBrowserDefaults}), no profile, kept until
 *      the session ends or the browser idles.
 *
 * The session's own browser is one `browser_account_runs` row with purpose
 * `session` and no account: the same runtime row, compute window and proxy feed
 * as an account's browser (./usage.ts). The row is written before the create,
 * with the browser id empty, so a create that outlives one launch (a cold start)
 * is picked up by the next launch through the same Idempotency-Key.
 *
 * Every browser is restricted CDP: the agent drives pages but cannot read
 * cookies or stored data, so a login typed by the credential plugin stays out
 * of the agent's reach (see the PR for the agent-browser command matrix).
 *
 * Anything that makes the cloud browser unusable answers `{kind: 'local'}`: the
 * plugin then starts the sandbox's own Chromium, as without the flag. Two
 * refusals are not fallbacks: an account that cannot pay (402, the sandbox
 * admission gate) and a Browser account the session asked for that is busy or
 * signed out (the session never browses as another identity instead).
 *
 * Billing: a cloud browser is a 2 vCPU / 2 GB / 10 GB sandbox to Kortix. Its
 * compute window (workload `browser`) is charged by the sandbox meter at the
 * sandbox rate (./usage.ts), and its managed-proxy bytes arrive in the
 * residential-proxy charge feed keyed by its sandbox id. A deployment with
 * billing off (self-host on its own Platinum key) is not charged.
 */
import { and, desc, eq, gt, inArray, isNotNull, isNull, lt, sql } from 'drizzle-orm';
import { browserAccountRuns, browserAccounts, connectorConnections, projectSessions, sessionSandboxes } from '@kortix/db';
import { accountDataBoundary } from '../../../accounts/data-boundary-core';
import { resolveFeatureFlag } from '../../../feature-flags/registry';
import { logger } from '../../../lib/logger';
import { db } from '../../../shared/db';
import { metadataMerge, projectsView, updateProjectRowsReturning } from '../../../workspaces/rows';
import { BrowserAccountError, closeForCaller, requireFunded } from './accounts';
import * as platinum from './platinum';
import { type BrowserSettings, DEFAULT_BROWSER_SETTINGS, browserCreateFields, settingsFromStored, settingsToStored } from './settings';
import { EU_BOUNDARY_COUNTRIES } from './site';
import { meterBrowserAlive, meterBrowserClosed, meterBrowserOpened } from './usage';

/** A refusal the plugin, the CLI or a person can act on. */
export class SessionBrowserError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'SessionBrowserError';
  }
}

type RunRow = typeof browserAccountRuns.$inferSelect;

/** Where `project.metadata` keeps the workspace's browser defaults: `{country, settings}` (./settings.ts settingsToStored). */
export const BROWSER_DEFAULTS_METADATA_KEY = 'browser_defaults';
/**
 * A session's browser lives as long as its session: the defaults let one run
 * four hours in one go and pause after ten idle minutes. A paused browser is
 * deleted by the sweep; the next agent-browser command starts a new one.
 */
export const SESSION_BROWSER_DEFAULTS: Readonly<BrowserSettings> = Object.freeze({
  ...DEFAULT_BROWSER_SETTINGS,
  idle_minutes: 10,
  max_minutes: 240,
});

/** How long one launch waits for Platinum: under agent-browser's 30 s launch read (CLI deadline 27 s). */
const LAUNCH_WAIT_MS = 20_000;
/** How long a launch warms a fresh browser's CDP before handing it over (inside the plugin's 27 s, after the create's 20 s at most). */
const CDP_WARM_MS = 6_000;
/** The CDP URL agent-browser connects with. A connection outlives its URL; a relaunch mints a new one. */
const CDP_TTL_SECONDS = 3_600;
/** A create still pending after this long gives the agent its own Chromium instead (a cold start takes up to ~60 s). */
const SLOW_CREATE_FALLBACK_MS = 90_000;
/** A create nobody finished in this long is abandoned: the sweep deletes what it left. */
const PENDING_ABANDON_MS = 3 * 60_000;
/** A person's take-control: the agent's input is held this long at most, or until they release it. */
const TAKEOVER_SECONDS = 1_800;
/** Live links for the panel: short, minted per viewer, never stored. */
const LIVE_LINK_SECONDS = 900;

// ─── workspace defaults ────────────────────────────────────────────────────

/** The workspace's browser defaults: what a session's own browser is created with. */
export function readWorkspaceBrowserDefaults(projectMetadata: unknown): BrowserSettings {
  const meta = (projectMetadata && typeof projectMetadata === 'object' ? projectMetadata : {}) as Record<string, unknown>;
  const stored = meta[BROWSER_DEFAULTS_METADATA_KEY] as { country?: unknown; settings?: unknown } | undefined;
  if (!stored || typeof stored !== 'object') return { ...SESSION_BROWSER_DEFAULTS };
  const settings = (stored.settings && typeof stored.settings === 'object' ? stored.settings : {}) as Record<string, unknown>;
  const read = settingsFromStored(typeof stored.country === 'string' ? stored.country : SESSION_BROWSER_DEFAULTS.country, {
    idle_minutes: SESSION_BROWSER_DEFAULTS.idle_minutes,
    max_minutes: SESSION_BROWSER_DEFAULTS.max_minutes,
    ...settings,
  });
  // A custom proxy's credentials live only on a Browser account (./proxy-credentials.ts): the workspace default never has one.
  return read.proxy === 'custom' ? { ...read, proxy: 'none', custom_proxy: null } : read;
}

/** Keep the workspace's browser defaults; the settings as stored, or null when the workspace is gone. */
export async function saveWorkspaceBrowserDefaults(projectId: string, settings: BrowserSettings): Promise<BrowserSettings | null> {
  const [row] = await updateProjectRowsReturning(eq(projectsView.projectId, projectId), {
    metadata: metadataMerge({ [BROWSER_DEFAULTS_METADATA_KEY]: settingsToStored(settings) }),
    updatedAt: new Date(),
  });
  return row ? readWorkspaceBrowserDefaults(row.metadata) : null;
}

/**
 * A person may watch: a member started the session in Kortix. A trigger, a
 * schedule, a channel or the API start sessions nobody watches; their browser
 * runs headless (same size and price, no window to draw).
 */
export function sessionIsAttended(session: { origin: string; initiatorType: string | null }): boolean {
  return session.origin === 'user' && (session.initiatorType === null || session.initiatorType === 'member');
}

/** The fields of POST /v1/browsers for a session's own browser. */
export function sessionBrowserCreateFields(settings: BrowserSettings, opts: { attended: boolean }): Record<string, unknown> {
  const fields = browserCreateFields(settings, { purpose: 'agent', customProxy: null });
  if (!opts.attended) fields.headful = false;
  return fields;
}

// ─── launch: the provider plugin asks for the session's browser ────────────

export interface LaunchInput {
  projectId: string;
  accountId: string;
  sessionId: string;
  /** The person the session acts for (the session token's user). */
  userId: string | null;
  projectMetadata: unknown;
  /** Whether the session may still use a Browser account, by the connector's own call rule (the route asks the gateway's resolver). */
  mayUseAccount: AccountGate;
}

export type LaunchAnswer =
  | { kind: 'cloud'; cdp_url: string; run_id: string; browser: 'session' | 'account'; account: string | null; headful: boolean }
  | { kind: 'local'; reason: string; message: string };

function local(reason: string, message: string): LaunchAnswer {
  return { kind: 'local', reason, message };
}

interface SessionRow {
  sessionId: string;
  accountId: string;
  projectId: string;
  origin: string;
  initiatorType: string | null;
  createdBy: string | null;
}

async function loadSession(projectId: string, sessionId: string): Promise<SessionRow> {
  const [row] = await db
    .select({
      sessionId: projectSessions.sessionId,
      accountId: projectSessions.accountId,
      projectId: projectSessions.projectId,
      origin: projectSessions.origin,
      initiatorType: projectSessions.initiatorType,
      createdBy: projectSessions.createdBy,
    })
    .from(projectSessions)
    .where(and(eq(projectSessions.projectId, projectId), eq(projectSessions.sessionId, sessionId)))
    .limit(1);
  if (!row) throw new SessionBrowserError(404, 'session_not_found', 'Session not found in this workspace.');
  return row as SessionRow;
}

/**
 * The browser for one agent-browser launch in this session: a fresh CDP URL to
 * the session's cloud browser, or `local` when the cloud browser cannot be
 * used. Throws `session_browser_starting` while Platinum is still starting
 * it (the next launch picks the same browser up).
 */
export async function launchSessionBrowser(input: LaunchInput): Promise<LaunchAnswer> {
  if (!resolveFeatureFlag(input.projectMetadata, 'session_browser')) {
    return local('flag_off', 'The cloud browser is off for this workspace. Using the browser inside the sandbox.');
  }
  if (!platinum.browsersConfigured()) {
    return local('not_configured', 'This deployment has no cloud browsers. Using the browser inside the sandbox.');
  }
  const session = await loadSession(input.projectId, input.sessionId);
  // A cloud browser is billed like a sandbox of its size, so it is admitted like one:
  // the account that cannot start a session gets the same 402 here (no silent fallback).
  try {
    await requireFunded(input.accountId);
  } catch (error) {
    if (error instanceof BrowserAccountError) throw new SessionBrowserError(error.status, error.code, error.message, error.details);
    throw error;
  }

  // 1: a Browser account this session holds. Only the connector's `open` (through the gateway, its grant and audience
  // rules) gives a session an account's lease; the launch never opens, binds or extends one. It hands out a CDP URL to the
  // browser that lease already holds, valid no longer than the lease.
  const held = await accountForSession(input.projectId, input.sessionId);
  // An account the session may no longer use (grant revoked, audience narrowed): its own browser instead, never the account's.
  const account = held && (await input.mayUseAccount(held.connectionId)) ? held : null;
  if (account) {
    const browser = account.platinumBrowserId ? await platinum.getBrowser(account.platinumBrowserId).catch(() => null) : null;
    if (!account.platinumBrowserId || !browser || !platinum.LIVE_BROWSER_STATUSES.has(browser.status)) {
      // The session asked for this identity: never browse as someone else instead.
      throw new SessionBrowserError(409, 'session_browser_account_not_open', `“${account.label}” is not open. Open it again: kortix connectors call kortix-browser open`);
    }
    const ttl = Math.max(60, Math.floor((account.leaseExpiresAt.getTime() - Date.now()) / 1000));
    const cdp = await platinum.mintCdpUrl(account.platinumBrowserId, ttl).catch((error) => {
      if (platinum.notReadyYet(error)) {
        throw new SessionBrowserError(409, 'session_browser_starting', 'The account’s browser is restarting. Run the command again in 15 seconds.', { retry_after_seconds: 15 });
      }
      throw asSessionBrowserError(error);
    });
    const run = await openRunOfBrowser(account.browserAccountId);
    if (run) await meterBrowserAlive(run);
    await closeOwnBrowser(input.sessionId, 'account_browser');
    return { kind: 'cloud', cdp_url: cdp.cdp_url, run_id: run ?? '', browser: 'account', account: account.label, headful: browser.headful ?? false };
  }

  // 2: the session's own browser.
  const boundary = await accountDataBoundary(input.accountId).catch(() => null);
  const settings = readWorkspaceBrowserDefaults(input.projectMetadata);
  // The same rule the settings save applies (./settings.ts), again here: a value saved before the boundary was on.
  if (boundary === 'eu' && (!EU_BOUNDARY_COUNTRIES.has(settings.country) || (settings.region !== null && !settings.region.startsWith('eu-')))) {
    return local('data_boundary', 'This workspace keeps its data in the EU and its browser country or region is outside it. Pick an EU country and region in Settings → Browser. Using the browser inside the sandbox.');
  }
  const attended = sessionIsAttended(session);
  try {
    return await ensureOwnBrowser(session, input, settings, attended);
  } catch (error) {
    if (error instanceof SessionBrowserError) throw error;
    if (error instanceof platinum.BrowserPlatformError) {
      logPlatformFailure('session browser create failed', error);
      return local(`platinum_${error.code ?? error.status}`, `The cloud browser could not start (${platformReason(error)}). Using the browser inside the sandbox.`);
    }
    throw error;
  }
}

function platformReason(error: platinum.BrowserPlatformError): string {
  if (error.status === 429 || error.code === 'pool_exceeded' || error.code === 'quota_exceeded') return 'no capacity right now';
  if (error.code === 'residential_proxy_requires_payment' || error.code === 'residential_proxy_unavailable') return 'the residential network is not available';
  if (error.code === 'proxy_exit_unreachable' || error.code === 'proxy_unreachable') return 'the proxy does not answer';
  return error.code ?? `HTTP ${error.status}`;
}

function logPlatformFailure(what: string, error: unknown): void {
  logger.warn(`[session-browser] ${what}`, {
    status: error instanceof platinum.BrowserPlatformError ? error.status : null,
    code: error instanceof platinum.BrowserPlatformError ? error.code : null,
    error: error instanceof Error ? error.message.slice(0, 300) : String(error),
  });
}

/** The session's open own-browser run (purpose `session`), if any. */
async function openOwnRun(sessionId: string): Promise<RunRow | null> {
  const [row] = await db
    .select()
    .from(browserAccountRuns)
    .where(and(eq(browserAccountRuns.sessionId, sessionId), eq(browserAccountRuns.purpose, 'session'), isNull(browserAccountRuns.closedAt)))
    .limit(1);
  return row ?? null;
}

function platinumMetadata(session: SessionRow, runId: string): Record<string, string> {
  return {
    kortix_workspace: session.accountId,
    kortix_project: session.projectId,
    kortix_session: session.sessionId.slice(0, 512),
    kortix_purpose: 'session',
    kortix_run: runId,
  };
}

async function ensureOwnBrowser(session: SessionRow, input: LaunchInput, settings: BrowserSettings, attended: boolean): Promise<LaunchAnswer> {
  let run = await openOwnRun(session.sessionId);
  if (run?.platinumBrowserId) {
    const browser = await platinum.getBrowser(run.platinumBrowserId);
    if (browser && platinum.LIVE_BROWSER_STATUSES.has(browser.status)) {
      const cdp = await platinum.mintCdpUrl(run.platinumBrowserId, CDP_TTL_SECONDS).catch((error) => {
        if (platinum.notReadyYet(error)) {
          throw new SessionBrowserError(409, 'session_browser_starting', 'The cloud browser is restarting. Run the command again in 15 seconds.', { retry_after_seconds: 15 });
        }
        throw error;
      });
      await meterBrowserAlive(run.runId);
      return { kind: 'cloud', cdp_url: cdp.cdp_url, run_id: run.runId, browser: 'session', account: null, headful: browser.headful ?? attended };
    }
    // Paused at its idle timeout, deleted at its hard stop, failed: start a new one.
    await closeOwnRun(run, browser ? `browser_${browser.status}` : 'browser_gone', { deleteBrowser: !!browser && browser.status !== 'deleted' });
    run = null;
  }
  if (!run) {
    // One open run per session (partial unique index): a concurrent launch reads the winner's row.
    const [inserted] = await db
      .insert(browserAccountRuns)
      .values({
        browserAccountId: null,
        accountId: session.accountId,
        projectId: session.projectId,
        sessionId: session.sessionId,
        userId: input.userId,
        purpose: 'session',
        platinumBrowserId: null,
      })
      .onConflictDoNothing()
      .returning();
    run = inserted ?? (await openOwnRun(session.sessionId));
    if (!run) throw new SessionBrowserError(409, 'session_browser_starting', 'The cloud browser is starting. Run the command again.', { retry_after_seconds: 5 });
    if (run.platinumBrowserId) return ensureOwnBrowser(session, input, settings, attended);
  }
  if (Date.now() - run.openedAt.getTime() > SLOW_CREATE_FALLBACK_MS) {
    // A create that has not answered in 90 s (Platinum down or overloaded): stop
    // waiting, so the agent is not told `starting` forever.
    await closeOwnRun(run, 'create_too_slow', { deleteBrowser: false });
    return local('platinum_slow', 'The cloud browser did not start in 90 seconds. Using the browser inside the sandbox.');
  }

  let browser: platinum.PlatinumBrowser;
  try {
    browser = await platinum.createBrowser({
      profileId: null,
      fields: sessionBrowserCreateFields(settings, { attended }),
      maxDurationMinutes: settings.max_minutes,
      metadata: platinumMetadata(session, run.runId),
      idempotencyKey: `kortix-session-browser-${run.runId}`,
      waitMs: LAUNCH_WAIT_MS,
    });
  } catch (error) {
    if (platinum.stillStarting(error)) {
      throw new SessionBrowserError(409, 'session_browser_starting', 'The cloud browser is still starting (a cold start can take a minute). Run the command again: it picks up the same browser.', {
        retry_after_seconds: 10,
      });
    }
    // A create Platinum refused leaves no browser behind: the run closes, the next launch tries again.
    await closeOwnRun(run, 'create_failed', { deleteBrowser: false });
    throw error;
  }
  const [updated] = await db
    .update(browserAccountRuns)
    .set({ platinumBrowserId: browser.id, platinumSandboxId: browser.sandbox_id ?? null })
    .where(eq(browserAccountRuns.runId, run.runId))
    .returning();
  // Platinum bills from its sandbox's start, before the create answers: the window opens there, as for an account's browser.
  const times = browser.sandbox_id ? await platinum.getSandboxTimes(browser.sandbox_id).catch(() => null) : null;
  await meterBrowserOpened(updated ?? run, null, times?.startedAt ?? null);
  const cdpUrl = browser.cdp_url ?? (await platinum.mintCdpUrl(browser.id, CDP_TTL_SECONDS)).cdp_url;
  // A fresh browser can answer slower than agent-browser's 5 s connect for its first seconds: warm it first.
  const warm = await platinum.warmCdp(cdpUrl, { budgetMs: CDP_WARM_MS });
  if (!warm) logger.info('[session-browser] the new browser was still slow after the warm-up', { run_id: run.runId });
  return { kind: 'cloud', cdp_url: cdpUrl, run_id: run.runId, browser: 'session', account: null, headful: browser.headful ?? attended };
}

/** Delete the run's browser (reading its usage first), close the run and its compute window. Each step tolerates "already gone". */
async function closeOwnRun(run: RunRow, reason: string, opts: { deleteBrowser: boolean }): Promise<void> {
  let usage: platinum.BrowserUsage | null = null;
  if (run.platinumBrowserId && opts.deleteBrowser) {
    usage = await platinum.getBrowser(run.platinumBrowserId).then((b) => b?.usage ?? null).catch(() => null);
    await platinum.deleteBrowser(run.platinumBrowserId);
  }
  if (!run.platinumBrowserId) {
    // A create still in flight, or one whose answer was lost: find it by its tag.
    for (const stray of await platinum.listBrowsers({ kortix_run: run.runId }).catch(() => [])) {
      if (stray.status !== 'deleted') await platinum.deleteBrowser(stray.id).catch(() => {});
    }
  }
  const [closed] = await db
    .update(browserAccountRuns)
    .set({
      closedAt: new Date(),
      closeReason: reason.slice(0, 32),
      ...(usage && Number.isFinite(usage.residential_bytes) ? { proxyBytes: Math.max(0, Math.round(usage.residential_bytes)) } : {}),
    })
    .where(and(eq(browserAccountRuns.runId, run.runId), isNull(browserAccountRuns.closedAt)))
    .returning({ runId: browserAccountRuns.runId });
  if (closed) await meterBrowserClosed(closed.runId);
}

/** Close the session's own browser, if it has one open. */
async function closeOwnBrowser(sessionId: string, reason: string): Promise<void> {
  const run = await openOwnRun(sessionId);
  if (run) await closeOwnRun(run, reason, { deleteBrowser: true });
}

// ─── accounts: the session browser IS the account's browser ────────────────

interface SessionAccount {
  browserAccountId: string;
  connectionId: string;
  platinumBrowserId: string | null;
  label: string;
  leaseExpiresAt: Date;
}

/** The Browser account whose agent lease this session holds now (granted by the connector's `open`), with the lease's end. */
async function accountForSession(projectId: string, sessionId: string): Promise<SessionAccount | null> {
  const now = new Date();
  const [held] = await db
    .select({
      browserAccountId: browserAccounts.browserAccountId,
      connectionId: browserAccounts.connectionId,
      platinumBrowserId: browserAccounts.platinumBrowserId,
      label: connectorConnections.label,
      leaseExpiresAt: browserAccounts.leaseExpiresAt,
    })
    .from(browserAccounts)
    .innerJoin(connectorConnections, eq(connectorConnections.connectionId, browserAccounts.connectionId))
    .where(
      and(
        eq(browserAccounts.projectId, projectId),
        eq(browserAccounts.leaseHolder, `session:${sessionId}`),
        eq(browserAccounts.leaseKind, 'agent'),
        gt(browserAccounts.leaseExpiresAt, now),
        sql`${connectorConnections.status} <> 'revoked'`,
      ),
    )
    .limit(1);
  return held?.leaseExpiresAt && held.connectionId ? { ...held, connectionId: held.connectionId, leaseExpiresAt: held.leaseExpiresAt } : null;
}

async function openRunOfBrowser(browserAccountId: string): Promise<string | null> {
  const [run] = await db
    .select({ runId: browserAccountRuns.runId })
    .from(browserAccountRuns)
    .where(and(eq(browserAccountRuns.browserAccountId, browserAccountId), isNull(browserAccountRuns.closedAt)))
    .orderBy(desc(browserAccountRuns.openedAt))
    .limit(1);
  return run?.runId ?? null;
}

// ─── close: `agent-browser close` ───────────────────────────────────────────

/** `agent-browser close` in the session: its own browser is deleted; an account's is saved and closed. */
export async function closeSessionBrowser(input: { projectId: string; sessionId: string; userId: string | null; runId: string }): Promise<{ closed: boolean }> {
  const [run] = await db
    .select()
    .from(browserAccountRuns)
    .where(and(eq(browserAccountRuns.runId, input.runId), eq(browserAccountRuns.projectId, input.projectId), eq(browserAccountRuns.sessionId, input.sessionId)))
    .limit(1);
  if (!run || run.closedAt) return { closed: false };
  if (run.purpose === 'session') {
    await closeOwnRun(run, 'closed', { deleteBrowser: true });
    return { closed: true };
  }
  if (run.purpose === 'agent' && run.browserAccountId) {
    const [account] = await db
      .select({ connectionId: browserAccounts.connectionId })
      .from(browserAccounts)
      .where(eq(browserAccounts.browserAccountId, run.browserAccountId))
      .limit(1);
    if (account?.connectionId) {
      const result = await closeForCaller({
        projectId: input.projectId,
        connectionId: account.connectionId,
        caller: { sessionId: input.sessionId, userId: input.userId },
        save: true,
      });
      return { closed: result.closed };
    }
  }
  return { closed: false };
}

// ─── the person's view ──────────────────────────────────────────────────────

export interface SessionBrowserView {
  kind: 'session' | 'account';
  /** `starting` while the create runs; then Platinum's status. */
  state: string;
  account: string | null;
  headful: boolean;
  country: string | null;
  proxy: string;
  takeover: null | { active: boolean; instructions: string | null; expires_at: string | null };
}

interface CurrentBrowser {
  kind: 'session' | 'account';
  browserId: string | null;
  runId: string | null;
  account: string | null;
  /** The Browser account's connection, when the session browses in one. */
  connectionId: string | null;
}

/**
 * Whether the person asking may use a Browser account (the Browser account
 * routes' rule: a member's account is its owner's alone, a workspace account
 * its audience's). A session's browser that IS an account's browser is shown,
 * linked or handed over only to a person who passes it; reading the session is
 * not enough.
 */
export type AccountGate = (connectionId: string) => Promise<boolean>;

async function currentBrowserFor(projectId: string, sessionId: string, mayUseAccount: AccountGate): Promise<CurrentBrowser | null> {
  const current = await currentBrowser(projectId, sessionId);
  if (current?.kind === 'account' && !(current.connectionId && (await mayUseAccount(current.connectionId)))) return null;
  return current;
}

async function currentBrowser(projectId: string, sessionId: string): Promise<CurrentBrowser | null> {
  const now = new Date();
  const [held] = await db
    .select({
      browserAccountId: browserAccounts.browserAccountId,
      platinumBrowserId: browserAccounts.platinumBrowserId,
      label: connectorConnections.label,
      connectionId: browserAccounts.connectionId,
    })
    .from(browserAccounts)
    .innerJoin(connectorConnections, eq(connectorConnections.connectionId, browserAccounts.connectionId))
    .where(
      and(
        eq(browserAccounts.projectId, projectId),
        eq(browserAccounts.leaseHolder, `session:${sessionId}`),
        eq(browserAccounts.leaseKind, 'agent'),
        gt(browserAccounts.leaseExpiresAt, now),
        isNotNull(browserAccounts.platinumBrowserId),
      ),
    )
    .limit(1);
  if (held) {
    return { kind: 'account', browserId: held.platinumBrowserId, runId: await openRunOfBrowser(held.browserAccountId), account: held.label, connectionId: held.connectionId };
  }
  const run = await openOwnRun(sessionId);
  if (run) return { kind: 'session', browserId: run.platinumBrowserId, runId: run.runId, account: null, connectionId: null };
  return null;
}

/** What the session's browser is now, for the Cloud browser panel and `kortix browser status`. No link, no Platinum id. */
export async function sessionBrowserView(input: {
  projectId: string;
  sessionId: string;
  projectMetadata: unknown;
  /** A person asking (the panel); absent for the session's own box. */
  mayUseAccount?: AccountGate;
}): Promise<SessionBrowserView | null> {
  const current = input.mayUseAccount
    ? await currentBrowserFor(input.projectId, input.sessionId, input.mayUseAccount)
    : await currentBrowser(input.projectId, input.sessionId);
  if (!current) return null;
  const settings = readWorkspaceBrowserDefaults(input.projectMetadata);
  if (!current.browserId) {
    return { kind: current.kind, state: 'starting', account: current.account, headful: settings.display === 'headful', country: settings.country, proxy: settings.proxy, takeover: null };
  }
  const browser = await platinum.getBrowser(current.browserId).catch(() => null);
  const handoff = browser?.handoff ?? null;
  const proxy = browser?.proxy as { type?: unknown; country?: unknown } | null | undefined;
  return {
    kind: current.kind,
    state: browser?.status ?? 'deleted',
    account: current.account,
    headful: browser?.headful ?? false,
    country: typeof proxy?.country === 'string' ? proxy.country : (current.kind === 'session' ? settings.country : null),
    proxy: proxy ? (proxy.type === 'managed' ? 'managed' : 'custom') : 'none',
    takeover: handoff ? { active: handoff.status === 'active', instructions: handoff.instructions ?? null, expires_at: handoff.expires_at ?? null } : null,
  };
}

async function requireRunningBrowser(projectId: string, sessionId: string, mayUseAccount: AccountGate): Promise<CurrentBrowser & { browserId: string }> {
  const current = await currentBrowserFor(projectId, sessionId, mayUseAccount);
  if (!current?.browserId) {
    throw new SessionBrowserError(409, 'session_browser_none', 'This session has no cloud browser yet. It starts when the agent first opens a page.');
  }
  return current as CurrentBrowser & { browserId: string };
}

function asSessionBrowserError(error: unknown): Error {
  if (error instanceof SessionBrowserError) return error;
  if (error instanceof platinum.BrowserPlatformError) {
    if (error.code === 'browser_not_running' || error.code === 'browser_not_ready') {
      return new SessionBrowserError(409, 'session_browser_not_running', 'The cloud browser is not running right now. It starts again when the agent opens a page.');
    }
    if (error.code === 'handoff_active') return new SessionBrowserError(409, 'session_browser_takeover_active', 'Someone already has control of this browser.');
    return new SessionBrowserError(502, 'session_browser_platform_error', `The browser platform failed: ${error.message}`);
  }
  return error instanceof Error ? error : new Error(String(error));
}

/**
 * A live link for one viewer of the session's browser. `view` to watch;
 * `control` and `drive` act on the page, so the route gives them only to a
 * person who may manage the session. Never stored, never logged.
 */
export async function sessionBrowserLiveLink(input: { projectId: string; sessionId: string; mode: platinum.LiveMode; mayUseAccount: AccountGate }): Promise<platinum.LiveLink> {
  const current = await requireRunningBrowser(input.projectId, input.sessionId, input.mayUseAccount);
  try {
    return await platinum.mintLiveLink(current.browserId, input.mode, LIVE_LINK_SECONDS);
  } catch (error) {
    throw asSessionBrowserError(error);
  }
}

/**
 * A person takes control: a Platinum handoff holds the agent's input (it can
 * still read the page), and the person gets a `drive` link (tabs and address
 * bar). Ends with {@link releaseSessionBrowser} or after 30 minutes.
 */
export async function takeOverSessionBrowser(input: { projectId: string; sessionId: string; personName: string | null; mayUseAccount: AccountGate }): Promise<{
  live_url: string;
  expires_at: string;
  handoff_id: string | null;
}> {
  const current = await requireRunningBrowser(input.projectId, input.sessionId, input.mayUseAccount);
  try {
    const handoff = await platinum.startHandoff(current.browserId, {
      instructions: `${input.personName ?? 'A person'} has control. The agent waits until they release it.`,
      timeoutSeconds: TAKEOVER_SECONDS,
      block: 'input',
    });
    const drive = await platinum.mintLiveLink(current.browserId, 'drive', TAKEOVER_SECONDS);
    return { live_url: drive.url, expires_at: drive.expires_at, handoff_id: handoff.handoff_id };
  } catch (error) {
    throw asSessionBrowserError(error);
  }
}

/** The person gives control back: the handoff ends and the agent's input flows again. */
export async function releaseSessionBrowser(input: { projectId: string; sessionId: string; handoffId: string | null; mayUseAccount: AccountGate }): Promise<{ released: boolean }> {
  const current = await requireRunningBrowser(input.projectId, input.sessionId, input.mayUseAccount);
  try {
    await platinum.completeHandoff(current.browserId, { handoffId: input.handoffId, result: 'done' });
    return { released: true };
  } catch (error) {
    if (error instanceof platinum.BrowserPlatformError && error.code === 'no_active_handoff') return { released: false };
    throw asSessionBrowserError(error);
  }
}

// ─── the worker: a browser goes when its session ends or idles ──────────────

export interface SessionBrowserSweepResult {
  alive: number;
  closed: number;
  strays: number;
  errors: number;
}

/**
 * Leader, every minute (worker/jobs/browser-accounts.ts):
 * 1. Each open session browser: its session's box stopped, archived or gone,
 *    or the session holds a Browser account → delete it. Platinum paused it
 *    (idle), deleted it (its hard stop) or it failed → close it. Running → a
 *    liveness stamp on its compute window.
 * 2. A create nobody finished in 3 minutes → delete what Platinum made, close.
 * 3. Platinum browsers tagged `kortix_purpose=session` whose run is closed or
 *    missing (a lost answer, a crash between create and record) → delete.
 */
export async function sweepSessionBrowsers(limit = 100): Promise<SessionBrowserSweepResult> {
  const result: SessionBrowserSweepResult = { alive: 0, closed: 0, strays: 0, errors: 0 };
  if (!platinum.browsersConfigured()) return result;
  const rows = await db
    .select({ run: browserAccountRuns, boxStatus: sessionSandboxes.status })
    .from(browserAccountRuns)
    .leftJoin(sessionSandboxes, eq(sessionSandboxes.sessionId, browserAccountRuns.sessionId))
    .where(and(eq(browserAccountRuns.purpose, 'session'), isNull(browserAccountRuns.closedAt)))
    .orderBy(browserAccountRuns.openedAt)
    .limit(limit);
  const now = Date.now();
  for (const { run, boxStatus } of rows) {
    try {
      if (!run.platinumBrowserId) {
        if (now - run.openedAt.getTime() > PENDING_ABANDON_MS) {
          await closeOwnRun(run, 'create_abandoned', { deleteBrowser: false });
          result.closed += 1;
        }
        continue;
      }
      if (boxStatus !== 'active' && boxStatus !== 'provisioning') {
        await closeOwnRun(run, 'session_ended', { deleteBrowser: true });
        result.closed += 1;
        continue;
      }
      if (run.sessionId && (await accountForSession(run.projectId, run.sessionId).then((a) => a !== null && a.platinumBrowserId !== null))) {
        await closeOwnRun(run, 'account_browser', { deleteBrowser: true });
        result.closed += 1;
        continue;
      }
      const browser = await platinum.getBrowser(run.platinumBrowserId);
      if (browser && platinum.LIVE_BROWSER_STATUSES.has(browser.status)) {
        await meterBrowserAlive(run.runId);
        result.alive += 1;
        continue;
      }
      await closeOwnRun(run, browser ? `browser_${browser.status}` : 'browser_gone', { deleteBrowser: !!browser && browser.status !== 'deleted' });
      result.closed += 1;
    } catch (error) {
      result.errors += 1;
      logger.warn('[session-browser] sweep step failed; the next tick retries', { runId: run.runId, error: String(error) });
    }
  }
  try {
    const tagged = (await platinum.listBrowsers({ kortix_purpose: 'session' })).filter((b) => b.status !== 'deleted');
    const runIds = tagged.map((b) => b.metadata?.kortix_run).filter((id): id is string => typeof id === 'string' && /^[0-9a-f-]{36}$/.test(id));
    const open = new Set(
      runIds.length === 0
        ? []
        : (
            await db
              .select({ runId: browserAccountRuns.runId })
              .from(browserAccountRuns)
              .where(and(inArray(browserAccountRuns.runId, runIds), isNull(browserAccountRuns.closedAt)))
          ).map((r) => r.runId),
    );
    for (const browser of tagged) {
      const runId = browser.metadata?.kortix_run;
      // A browser younger than a launch may not be recorded yet.
      const age = browser.created_at ? now - Date.parse(browser.created_at) : Infinity;
      if (typeof runId === 'string' && open.has(runId)) continue;
      if (age < PENDING_ABANDON_MS) continue;
      await platinum.deleteBrowser(browser.id).catch(() => {});
      result.strays += 1;
    }
  } catch (error) {
    result.errors += 1;
    logger.warn('[session-browser] stray scan failed; the next tick retries', { error: String(error) });
  }
  return result;
}

/** Old pending rows the sweep has not reached: for the invariant monitors. */
export async function countAbandonedSessionBrowserCreates(): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(browserAccountRuns)
    .where(
      and(
        eq(browserAccountRuns.purpose, 'session'),
        isNull(browserAccountRuns.closedAt),
        isNull(browserAccountRuns.platinumBrowserId),
        lt(browserAccountRuns.openedAt, new Date(Date.now() - 2 * PENDING_ABANDON_MS)),
      ),
    );
  return row?.n ?? 0;
}
