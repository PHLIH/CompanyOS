/**
 * The Browser connector: each account of `kortix_browser` is one Platinum saved
 * profile (./platinum.ts), a signed-in web identity a person names ("LinkedIn
 * (alice@acme)"). Kortix keeps its sign-in page, state and lease here
 * (`kortix.browser_accounts`).
 *
 *   person  createBrowserAccount → startConnect (live view) → completeConnect | cancelConnect
 *           deleteBrowserAccount
 *   agent   openForCaller → closeForCaller, statusForCaller, reportSignedOut
 *   worker  sweepBrowserAccounts (./sweep.ts): ended leases, gone browsers, removed accounts
 *
 * One browser per account at a time (./lease.ts). Every browser Kortix opens
 * is one `browser_account_runs` row and one compute window (./usage.ts).
 */
import { and, eq, gte, inArray, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
import { browserAccountRuns, browserAccounts, connectorConnections, connectors } from '@kortix/db';
import { checkBillingAdmission } from '../../../billing/services/billing-gate';
import { config } from '../../../config';
import { logger } from '../../../lib/logger';
import { db } from '../../../shared/db';
import { isUniqueViolation } from '../../../shared/postgres-errors';
import { connectConnection, revokeConnections } from '../../connection-status';
import { upsertConnectorInManifest } from '../../manifest-crud';
import { KORTIX_AGENT_SLUGS, KORTIX_AGENT_TITLES, kortixAgentMcpUrl, kortixAgentServiceForUrl } from '../host';
import { ensureKortixAgentAccount } from '../provision';
import { CONNECT_LEASE_MINUTES, agentLeaseMinutes, decideLease, holderFor, type LeaseKind } from './lease';
import * as platinum from './platinum';
import { deleteProxySecret, proxySecretName, readProxySecret, storeProxySecret } from './proxy-secret';
import {
  type BrowserSettings,
  browserCreateFields,
  type CustomProxyCredentials,
  DEFAULT_BROWSER_SETTINGS,
  identityChanges,
  parseBrowserSettings,
  settingsFromStored,
  settingsToStored,
} from './settings';
import { defaultAccountLabel, parseSiteUrl } from './site';
import { type BrowserAccountUsage, meterBrowserAlive, meterBrowserClosed, meterBrowserOpened, meterBrowserPaused, usageForAccounts } from './usage';

/** A refusal a person or an agent can act on: `code` is stable, `message` says what to do. */
export class BrowserAccountError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'BrowserAccountError';
  }
}

type AccountRow = typeof browserAccounts.$inferSelect;
type ConnectionRow = typeof connectorConnections.$inferSelect;

export interface BrowserCaller {
  sessionId: string | null;
  userId: string | null;
}

/** A Browser account as a person's UI reads it. No Platinum id, no link, no cookie. */
export interface BrowserAccountView {
  connection_id: string;
  label: string;
  owner_type: string;
  owner_id: string | null;
  site: { origin: string; host: string; start_url: string };
  country: string;
  /** The browser settings every open applies (./settings.ts). A custom proxy shows its server and secret name only. */
  settings: BrowserSettings;
  state: 'connecting' | 'connected' | 'signed_out';
  state_reason: string | null;
  in_use: { by: LeaseKind; until: string; holder_is_you: boolean } | null;
  usage: BrowserAccountUsage;
  last_saved_at: string | null;
  last_used_at: string | null;
  created_at: string;
}

/**
 * The sign-in window's state for the person: `ready` with this person's live
 * link, or `starting` while Platinum starts the browser (a cold start can take
 * a minute). Calling connect again re-asks for the same browser.
 */
export type ConnectLink = { status: 'ready'; live_url: string; expires_at: string } | { status: 'starting'; retry_after_ms: number };

/** A sign-in browser's hard stop, a few minutes past its lease. */
const CONNECT_MAX_MINUTES = CONNECT_LEASE_MINUTES + 5;
/** An agent browser's hard stop: the account's longest lease, plus a margin for the sweep. */
const AGENT_STOP_MARGIN_MINUTES = 10;
/** How long a person's request waits for a starting browser: under the API's 25 s request deadline. */
const CONNECT_WAIT_MS = 14_000;
/** How long an agent's open waits before it answers `browser_account_starting`. */
const AGENT_WAIT_MS = 45_000;
/** Navigating the sign-in page is best effort: the person can type the address. */
const OPEN_PAGE_WAIT_MS = 5_000;

// ─── rows ────────────────────────────────────────────────────────────────────

async function loadAccount(projectId: string, connectionId: string): Promise<{ row: AccountRow; connection: ConnectionRow }> {
  const [found] = await db
    .select({ row: browserAccounts, connection: connectorConnections })
    .from(browserAccounts)
    .innerJoin(connectorConnections, eq(connectorConnections.connectionId, browserAccounts.connectionId))
    .where(and(eq(browserAccounts.projectId, projectId), eq(browserAccounts.connectionId, connectionId)))
    .limit(1);
  if (!found || found.connection.status === 'revoked') {
    throw new BrowserAccountError(404, 'browser_account_not_found', 'No such Browser account in this workspace.');
  }
  return found;
}

async function updateAccount(browserAccountId: string, set: Partial<typeof browserAccounts.$inferInsert>): Promise<AccountRow> {
  const [row] = await db
    .update(browserAccounts)
    .set({ ...set, updatedAt: new Date() })
    .where(eq(browserAccounts.browserAccountId, browserAccountId))
    .returning();
  return row!;
}

const NO_USAGE: BrowserAccountUsage = { seconds: 0, proxy_bytes: 0 };

/** The account's browser settings, whole (missing keys take their defaults). */
export function accountSettings(row: Pick<AccountRow, 'country' | 'settings'>): BrowserSettings {
  return settingsFromStored(row.country, row.settings);
}

function view(row: AccountRow, connection: ConnectionRow, viewerHolder: string | null, usage: BrowserAccountUsage, now = new Date()): BrowserAccountView {
  const site = parseSiteUrl(row.startUrl);
  const leased = row.leaseExpiresAt && row.leaseExpiresAt > now && row.leaseHolder;
  return {
    connection_id: connection.connectionId,
    label: connection.label,
    owner_type: connection.ownerType,
    owner_id: connection.ownerId,
    site: { origin: row.siteOrigin, host: site.ok ? site.host : row.siteOrigin.replace(/^https:\/\//, ''), start_url: row.startUrl },
    country: row.country,
    settings: accountSettings(row),
    state: row.state,
    state_reason: row.stateReason,
    in_use: leased
      ? { by: row.leaseKind ?? 'agent', until: row.leaseExpiresAt!.toISOString(), holder_is_you: viewerHolder !== null && row.leaseHolder === viewerHolder }
      : null,
    usage,
    last_saved_at: row.lastSavedAt?.toISOString() ?? null,
    last_used_at: row.lastUsedAt?.toISOString() ?? null,
    created_at: row.createdAt.toISOString(),
  };
}

async function viewOne(row: AccountRow, connection: ConnectionRow, viewerHolder: string | null): Promise<BrowserAccountView> {
  const usage = (await usageForAccounts([row.browserAccountId])).get(row.browserAccountId) ?? NO_USAGE;
  return view(row, connection, viewerHolder, usage);
}

/** The Kortix page where a person signs an account in again. */
export function personUrl(projectId: string, connectionId: string): string {
  const base = (config.FRONTEND_URL || '').replace(/\/+$/, '');
  return `${base}/workspaces/${projectId}/admin/connectors/kortix/${KORTIX_AGENT_SLUGS.browser.replace(/_/g, '-')}?browser_account=${connectionId}`;
}

/** Kortix ids only (no PII): Platinum's own usage can be split per workspace. */
function platinumMetadata(row: Pick<AccountRow, 'accountId' | 'projectId' | 'browserAccountId'>, extra: Record<string, string> = {}): Record<string, string> {
  return { kortix_workspace: row.accountId, kortix_project: row.projectId, kortix_browser_account: row.browserAccountId, ...extra };
}

// ─── the connector ─────────────────────────────────────────────────────────

async function findBrowserConnector(projectId: string): Promise<{ connectorId: string; slug: string } | null> {
  const rows = await db
    .select({ connectorId: connectors.connectorId, slug: connectors.slug, providerType: connectors.providerType, config: connectors.config })
    .from(connectors)
    .where(eq(connectors.projectId, projectId));
  const row = rows.find((r) => r.providerType === 'mcp' && kortixAgentServiceForUrl(String((r.config as { url?: unknown } | null)?.url ?? '')) === 'browser');
  return row ? { connectorId: row.connectorId, slug: row.slug } : null;
}

/**
 * The Browser connector in the workspace: written to kortix.yaml like a catalog
 * install (sync materializes it), with no account. Idempotent. Never throws:
 * callers that need the connector use {@link ensureBrowserConnector}.
 */
export async function installKortixBrowser(projectId: string, accountId: string): Promise<void> {
  try {
    if (await findBrowserConnector(projectId)) return;
    const result = await upsertConnectorInManifest(projectId, accountId, {
      slug: KORTIX_AGENT_SLUGS.browser.replace(/_/g, '-'),
      name: KORTIX_AGENT_TITLES.browser,
      provider: 'mcp',
      url: kortixAgentMcpUrl('browser'),
      create_only: true,
    });
    if (!result.ok) logger.warn('[browser-connector] install failed', { projectId, error: result.error });
  } catch (error) {
    logger.warn('[browser-connector] install failed', { projectId, error: error instanceof Error ? error.message : String(error) });
  }
}

export async function ensureBrowserConnector(projectId: string, accountId: string): Promise<{ connectorId: string; slug: string }> {
  const found = await findBrowserConnector(projectId);
  if (found) return found;
  await installKortixBrowser(projectId, accountId);
  const installed = await findBrowserConnector(projectId);
  if (!installed) {
    throw new BrowserAccountError(503, 'browser_connector_unavailable', 'The Browser connector could not be added to this workspace. Try again in a minute.');
  }
  return installed;
}

/**
 * A new browser spends compute and proxy bytes the workspace pays for, like a
 * sandbox: the same admission gate a session create or wake runs, and the same
 * `402` body (`code` insufficient_credits / subscription_required, `balance`,
 * `billing_state`, `account_id`). A browser already open keeps working. With
 * Kortix billing off (a self-hosted deployment on its own Platinum key) the
 * gate admits and nothing is debited, as for its sandboxes.
 */
async function requireFunded(accountId: string): Promise<void> {
  const gate = await checkBillingAdmission(accountId);
  if (gate.ok) return;
  throw new BrowserAccountError(402, gate.reason, gate.message, {
    message: gate.message,
    balance: gate.balance,
    has_subscription: gate.hasSubscription,
    billing_state: gate.billingState,
    account_id: accountId,
  });
}

function requireBrowsers(): void {
  if (!platinum.browsersConfigured()) {
    throw new BrowserAccountError(503, 'browser_accounts_unavailable', 'Browser accounts need Platinum, and this deployment has none configured.');
  }
}

// ─── browsers: open and close, with their run and compute window ───────────

/**
 * The account's browser on its profile: created (or, on a retry, found again
 * through the same Idempotency-Key), recorded as a run, metered. Null while
 * Platinum is still starting it: the key stays on the row, and the next call
 * asks for that same browser.
 */
async function ensureBrowser(
  row: AccountRow,
  connectionId: string,
  purpose: LeaseKind,
  caller: BrowserCaller,
  waitMs: number,
): Promise<{ row: AccountRow; browser: platinum.PlatinumBrowser } | null> {
  let current = row;
  // The settings as they are now: a change since the last open applies here.
  const settings = accountSettings(current);
  const fields = browserCreateFields(settings, { purpose, customProxy: await customProxyFor(current, settings, caller) });
  if (!current.pendingBrowserKey) {
    const claimed = await claimCreate(current, purpose);
    if (!claimed.pendingBrowserKey) {
      // A concurrent call of the same holder (a dialog asking twice) created the browser first: answer that one.
      const existing = claimed.platinumBrowserId ? await platinum.getBrowser(claimed.platinumBrowserId) : null;
      return existing && platinum.LIVE_BROWSER_STATUSES.has(existing.status) ? { row: claimed, browser: existing } : null;
    }
    current = claimed;
  }
  let browser: platinum.PlatinumBrowser;
  try {
    browser = await platinum.createBrowser({
      profileId: current.platinumProfileId!,
      fields,
      maxDurationMinutes: purpose === 'connect' ? CONNECT_MAX_MINUTES : settings.max_minutes + AGENT_STOP_MARGIN_MINUTES,
      metadata: platinumMetadata(current, {
        kortix_purpose: purpose,
        ...(caller.sessionId ? { kortix_session: caller.sessionId.slice(0, 512) } : {}),
      }),
      idempotencyKey: current.pendingBrowserKey!,
      waitMs,
    });
  } catch (error) {
    if (platinum.stillStarting(error)) return null;
    throw error;
  }
  // Platinum's start time is one round trip; it does not depend on the two writes, so all three run at once.
  const timesRequest = browser.sandbox_id ? platinum.getSandboxTimes(browser.sandbox_id) : Promise.resolve(null);
  timesRequest.catch(() => {});
  const [updated, { run }] = await Promise.all([
    updateAccount(current.browserAccountId, {
      platinumBrowserId: browser.id,
      pendingBrowserKey: null,
      ...(purpose === 'agent' ? { lastUsedAt: new Date() } : {}),
    }),
    recordBrowserRun({
      browserAccountId: row.browserAccountId,
      accountId: row.accountId,
      projectId: row.projectId,
      sessionId: caller.sessionId,
      userId: caller.userId,
      purpose,
      platinumBrowserId: browser.id,
      platinumSandboxId: browser.sandbox_id ?? null,
    }),
  ]);
  // A run already closed (a concurrent cleanup recorded this browser as a stray and deleted it) was charged there.
  if (!run.closedAt) {
    // Platinum bills from its sandbox's start, seconds (on a slow start, a minute) before the create answers.
    const times = await timesRequest;
    await meterBrowserOpened(run, connectionId, times?.startedAt ?? null);
  }
  return { row: updated, browser };
}

type RunRow = typeof browserAccountRuns.$inferSelect;

/**
 * The create's Idempotency-Key, claimed with one conditional UPDATE: only a row
 * with no browser and no create in flight takes a new key. A concurrent call
 * that lost finds the winner's key (and so asks Platinum for the same browser)
 * or the winner's browser, never a second browser for the account.
 */
async function claimCreate(row: AccountRow, purpose: LeaseKind): Promise<AccountRow> {
  const [claimed] = await db
    .update(browserAccounts)
    .set({ pendingBrowserKey: `kortix-${purpose}-${row.browserAccountId}-${crypto.randomUUID()}`, updatedAt: new Date() })
    .where(
      and(
        eq(browserAccounts.browserAccountId, row.browserAccountId),
        isNull(browserAccounts.pendingBrowserKey),
        isNull(browserAccounts.platinumBrowserId),
      ),
    )
    .returning();
  if (claimed) return claimed;
  const [now] = await db.select().from(browserAccounts).where(eq(browserAccounts.browserAccountId, row.browserAccountId)).limit(1);
  return now ?? row;
}

/**
 * The run of one Platinum browser: the one already recorded, or a new one.
 * One run per browser, so one compute window and one charge, however many
 * callers race (a create that answers while a lease change records the same
 * browser as a stray): `browser_account_runs_browser_uniq` admits one row per
 * browser id, the insert is an upsert that does nothing on a conflict, and the
 * loser reads the winner's run.
 */
export async function recordBrowserRun(values: typeof browserAccountRuns.$inferInsert): Promise<{ run: RunRow; created: boolean }> {
  const [run] = await db.insert(browserAccountRuns).values(values).onConflictDoNothing({ target: browserAccountRuns.platinumBrowserId }).returning();
  if (run) return { run, created: true };
  const [existing] = await db.select().from(browserAccountRuns).where(eq(browserAccountRuns.platinumBrowserId, values.platinumBrowserId)).limit(1);
  return { run: existing!, created: false };
}

/** A custom proxy's server and credentials, read from its project secret for this open. */
async function customProxyFor(row: AccountRow, settings: BrowserSettings, caller: BrowserCaller): Promise<CustomProxyCredentials | null> {
  if (settings.proxy !== 'custom' || !settings.custom_proxy) return null;
  const credentials = await readProxySecret({
    projectId: row.projectId,
    accountId: row.accountId,
    name: settings.custom_proxy.secret,
    sessionId: caller.sessionId,
    userId: caller.userId,
  });
  if (!credentials) {
    throw new BrowserAccountError(
      409,
      'browser_account_proxy_secret_missing',
      `The account’s proxy secret ${settings.custom_proxy.secret} is missing, unreadable or not shared with you. Set the proxy again in the account’s settings.`,
    );
  }
  return credentials;
}

/**
 * Every browser Platinum holds for the account except `keep`: a create nobody
 * waited for, a lost answer, a create that failed after its sandbox ran. Each
 * is deleted and charged like any browser (./usage.ts): one Kortix never
 * recorded gets a run from its sandbox's start to now.
 * TODO(platinum #4104): a failed create whose sandbox Platinum already deleted
 * is not found here; `usage.final` on the deleted browser would let Kortix
 * charge its seconds too.
 */
async function deleteStrayBrowsers(row: AccountRow, keep: string | null): Promise<void> {
  const rows = await platinum.listBrowsers({ kortix_browser_account: row.browserAccountId });
  for (const browser of rows) {
    if (browser.id === keep || browser.status === 'deleted') continue;
    await recordStrayRun(row, browser);
    const usage = await platinum.getBrowser(browser.id).then((b) => b?.usage ?? null).catch(() => null);
    await platinum.deleteBrowser(browser.id);
    await closeRun(browser.id, 'stray', usage);
  }
}

/** A run for a browser Kortix did not record, with its compute window open from its sandbox's start (and stopped at its pause). */
async function recordStrayRun(row: AccountRow, browser: platinum.PlatinumBrowser): Promise<void> {
  const [known] = await db
    .select({ runId: browserAccountRuns.runId })
    .from(browserAccountRuns)
    .where(eq(browserAccountRuns.platinumBrowserId, browser.id))
    .limit(1);
  if (known) return;
  const times = browser.sandbox_id ? await platinum.getSandboxTimes(browser.sandbox_id) : null;
  // A sandbox that never started is not billed by Platinum.
  if (!times?.startedAt) return;
  const metadata = (browser as { metadata?: Record<string, unknown> }).metadata ?? {};
  const purpose: LeaseKind = metadata.kortix_purpose === 'connect' ? 'connect' : 'agent';
  const sessionId = typeof metadata.kortix_session === 'string' && metadata.kortix_session ? metadata.kortix_session : null;
  const { run, created } = await recordBrowserRun({
    browserAccountId: row.browserAccountId,
    accountId: row.accountId,
    projectId: row.projectId,
    sessionId,
    userId: null,
    purpose,
    platinumBrowserId: browser.id,
    platinumSandboxId: browser.sandbox_id ?? null,
    openedAt: times.startedAt,
  });
  // A create that answered meanwhile recorded it first: that run carries its charge.
  if (!created) return;
  await meterBrowserOpened(run, row.connectionId, times.startedAt);
  if (times.stoppedAt && times.stoppedAt > times.startedAt && (times.state === 'stopped' || times.state === 'archived')) {
    await meterBrowserPaused(run.runId, times.stoppedAt);
  } else {
    // Platinum lists it as running: the window bills up to now (the liveness clamp needs the evidence).
    await meterBrowserAlive(run.runId);
  }
}

/**
 * Delete the account's open browser (if any), close its run and compute
 * window, and clear the lease. Reads Platinum's usage first, for the account's
 * proxy total. Each step tolerates "already gone".
 * TODO(platinum ask: final usage at delete): the read before delete misses the last minute.
 */
async function closeBrowser(row: AccountRow, reason: string): Promise<AccountRow> {
  if (row.platinumBrowserId) {
    const browserId = row.platinumBrowserId;
    const usage = await platinum.getBrowser(browserId).then((b) => b?.usage ?? null).catch(() => null);
    await platinum.deleteBrowser(browserId);
    await closeRun(browserId, reason, usage);
  }
  // A create Platinum was still starting: find it by its tags and delete it too.
  if (row.pendingBrowserKey) await deleteStrayBrowsers(row, null);
  return updateAccount(row.browserAccountId, { platinumBrowserId: null, pendingBrowserKey: null, leaseKind: null, leaseHolder: null, leaseExpiresAt: null });
}

/** Close the open run of `browserId` and its compute window. */
export async function closeRun(browserId: string, reason: string, usage: platinum.BrowserUsage | null): Promise<void> {
  const [run] = await db
    .update(browserAccountRuns)
    .set({
      closedAt: new Date(),
      closeReason: reason.slice(0, 32),
      ...(usage && Number.isFinite(usage.residential_bytes) ? { proxyBytes: Math.max(0, Math.round(usage.residential_bytes)) } : {}),
    })
    .where(and(eq(browserAccountRuns.platinumBrowserId, browserId), isNull(browserAccountRuns.closedAt)))
    .returning({ runId: browserAccountRuns.runId });
  if (run) await meterBrowserClosed(run.runId);
}

/** The open run of a browser, for liveness stamps. */
async function openRunId(browserId: string): Promise<string | null> {
  return (await openRun(browserId))?.runId ?? null;
}

/** The open run of a browser, whole: the sweep reopens its compute window after an idle pause. */
async function openRun(browserId: string): Promise<typeof browserAccountRuns.$inferSelect | null> {
  const [run] = await db
    .select()
    .from(browserAccountRuns)
    .where(and(eq(browserAccountRuns.platinumBrowserId, browserId), isNull(browserAccountRuns.closedAt)))
    .limit(1);
  return run ?? null;
}

// ─── a person adds, signs in, removes ──────────────────────────────────────

export interface CreateBrowserAccountInput {
  projectId: string;
  accountId: string;
  userId: string;
  owner: 'me' | 'workspace';
  label?: string;
  siteUrl: unknown;
  country?: unknown;
  /** Browser settings (./settings.ts); unnamed fields take the defaults. `country` above wins over `settings.country`. */
  settings?: unknown;
  /** Whether the Kortix account's EU data boundary is on. */
  euBoundary: boolean;
}

/** The org's region keys, read only when a request names a region. */
async function regionKeysFor(raw: unknown): Promise<string[] | null> {
  const named = raw && typeof raw === 'object' && typeof (raw as { region?: unknown }).region === 'string' && (raw as { region: string }).region.trim();
  if (!named) return [];
  return (await platinum.listRegions())?.map((r) => r.region) ?? null;
}

/** A refused setting: `403 data_boundary` when the EU boundary refused it, else `400` naming the field. */
function settingsError(refusal: { field: string; error: string; boundary?: true }): BrowserAccountError {
  return refusal.boundary
    ? new BrowserAccountError(403, 'data_boundary', refusal.error, { feature: 'browser_accounts', field: refusal.field })
    : new BrowserAccountError(400, 'browser_account_settings_invalid', refusal.error, { field: refusal.field });
}

/** A new Browser account, and the live view its person signs in through. */
export async function createBrowserAccount(input: CreateBrowserAccountInput): Promise<{ account: BrowserAccountView; connect: ConnectLink }> {
  requireBrowsers();
  const site = parseSiteUrl(input.siteUrl);
  if (!site.ok) throw new BrowserAccountError(400, 'browser_account_site_invalid', site.error);
  const rawSettings = {
    ...(input.settings && typeof input.settings === 'object' && !Array.isArray(input.settings) ? (input.settings as Record<string, unknown>) : {}),
    ...(input.country !== undefined && input.country !== null && input.country !== '' ? { country: input.country } : {}),
  };
  const parsed = parseBrowserSettings(rawSettings, {
    current: { ...DEFAULT_BROWSER_SETTINGS, ...(input.euBoundary ? { country: 'DE' as const } : {}) },
    regions: await regionKeysFor(rawSettings),
    euBoundary: input.euBoundary,
  });
  if (!parsed.ok) throw settingsError(parsed);
  const label = (typeof input.label === 'string' && input.label.trim() ? input.label.trim() : defaultAccountLabel(site.host)).slice(0, 255);
  const connector = await ensureBrowserConnector(input.projectId, input.accountId);
  const connection = await createConnectionRow({
    accountId: input.accountId,
    projectId: input.projectId,
    connectorId: connector.connectorId,
    ownerType: input.owner === 'me' ? 'member' : 'project',
    ownerId: input.owner === 'me' ? input.userId : null,
    label,
    createdBy: input.userId,
  });
  const [row] = await db
    .insert(browserAccounts)
    .values({
      connectionId: connection.connectionId,
      accountId: input.accountId,
      projectId: input.projectId,
      connectorId: connector.connectorId,
      siteOrigin: site.origin,
      startUrl: site.startUrl,
      ...settingsToStored(parsed.settings),
      createdBy: input.userId,
    })
    .onConflictDoUpdate({
      // A removed account brought back under its old name starts a new identity.
      target: browserAccounts.connectionId,
      set: { siteOrigin: site.origin, startUrl: site.startUrl, ...settingsToStored(parsed.settings), state: 'connecting', stateReason: null, updatedAt: new Date() },
    })
    .returning();
  if (parsed.customProxy) {
    // The proxy's credentials go to a project secret named on the row; the row never holds them.
    const secret = proxySecretName(row!.browserAccountId);
    await storeProxySecret({ projectId: input.projectId, name: secret, credentials: parsed.customProxy, userId: input.userId });
    const withSecret = { ...parsed.settings, custom_proxy: { secret, server: parsed.settings.custom_proxy!.server } };
    await updateAccount(row!.browserAccountId, settingsToStored(withSecret));
  }
  let connect: ConnectLink;
  try {
    connect = await startConnect({ projectId: input.projectId, connectionId: connection.connectionId, userId: input.userId });
  } catch (error) {
    // No sign-in window, no account: a person never sees an account they could not sign in to.
    await deleteBrowserAccount({ projectId: input.projectId, connectionId: connection.connectionId }).catch(() => {});
    throw error;
  }
  const [fresh] = await db.select().from(browserAccounts).where(eq(browserAccounts.browserAccountId, row!.browserAccountId)).limit(1);
  return { account: view(fresh ?? row!, connection, `user:${input.userId}`, NO_USAGE), connect };
}

async function createConnectionRow(input: {
  accountId: string;
  projectId: string;
  connectorId: string;
  ownerType: 'member' | 'project';
  ownerId: string | null;
  label: string;
  createdBy: string;
}): Promise<ConnectionRow> {
  return db.transaction(async (tx) => {
    const sameOwner = and(
      eq(connectorConnections.connectorId, input.connectorId),
      eq(connectorConnections.ownerType, input.ownerType),
      input.ownerId === null ? isNull(connectorConnections.ownerId) : eq(connectorConnections.ownerId, input.ownerId),
    );
    const rows = await tx.select().from(connectorConnections).where(sameOwner).for('update');
    const existing = rows.find((r) => r.label.toLowerCase() === input.label.toLowerCase());
    if (existing && existing.status !== 'revoked') {
      throw new BrowserAccountError(409, 'browser_account_label_taken', `An account named “${input.label}” already exists. Pick another name.`);
    }
    const hasDefault = rows.some((r) => r.isDefault && r.status === 'active');
    if (existing) {
      // A person adds the same name again: bring the removed account back.
      const back = await connectConnection(existing.connectionId, { ...(hasDefault ? {} : { isDefault: true }) }, tx, 'reconnect');
      if (!back) throw new BrowserAccountError(409, 'browser_account_label_taken', `The name “${input.label}” is in use. Pick another name.`);
      return back;
    }
    try {
      const [created] = await tx
        .insert(connectorConnections)
        .values({
          accountId: input.accountId,
          projectId: input.projectId,
          connectorId: input.connectorId,
          ownerType: input.ownerType,
          ownerId: input.ownerId,
          label: input.label,
          status: 'active',
          isDefault: !hasDefault,
          createdBy: input.createdBy,
        })
        .returning();
      return created!;
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new BrowserAccountError(409, 'browser_account_label_taken', `The name “${input.label}” is in use. Pick another name.`);
      }
      throw error;
    }
  });
}

/**
 * Take the lease for `holder` with one conditional UPDATE: it lands only when
 * the lease is free, expired, or already this holder's of the same kind.
 */
async function takeLease(row: AccountRow, holder: string, kind: LeaseKind, minutes: number): Promise<AccountRow | null> {
  const now = new Date();
  const [taken] = await db
    .update(browserAccounts)
    .set({ leaseKind: kind, leaseHolder: holder, leaseExpiresAt: new Date(now.getTime() + minutes * 60_000), updatedAt: now })
    .where(
      and(
        eq(browserAccounts.browserAccountId, row.browserAccountId),
        or(
          isNull(browserAccounts.leaseExpiresAt),
          lt(browserAccounts.leaseExpiresAt, now),
          and(eq(browserAccounts.leaseHolder, holder), eq(browserAccounts.leaseKind, kind)),
        ),
      ),
    )
    .returning();
  return taken ?? null;
}

function busyError(heldBy: LeaseKind, until: Date): BrowserAccountError {
  return heldBy === 'connect'
    ? new BrowserAccountError(409, 'browser_account_busy', 'A person is signing this account in right now. Try again in a few minutes.', {
        held_by: 'connect',
        held_until: until.toISOString(),
      })
    : new BrowserAccountError(
        409,
        'browser_account_busy',
        `Another session is using this account until ${until.toISOString()}. One browser runs per account at a time: try again after that, or use another account.`,
        { held_by: 'agent', held_until: until.toISOString() },
      );
}

/**
 * Take the lease, or answer why not. A lease taken over after it ran out first
 * retires the previous holder's browser (an agent's is saved into the profile),
 * so no browser outlives its lease unrecorded.
 */
async function leaseOrBusy(projectId: string, connectionId: string, loaded: AccountRow, holder: string, kind: LeaseKind, minutes: number): Promise<AccountRow> {
  const decision = decideLease(loaded, holder, kind, new Date());
  if (decision.kind === 'busy') throw busyError(decision.heldBy, decision.until);
  const leased = await takeLease(loaded, holder, kind, minutes);
  if (leased && decision.kind === 'free') {
    // Retire only what the ended lease left behind (it was on the row before this call); a browser
    // or create that appeared since is a concurrent call of this same holder's, and it is kept.
    const leftBrowser = !!loaded.platinumBrowserId && loaded.platinumBrowserId === leased.platinumBrowserId;
    const leftCreate = !!loaded.pendingBrowserKey && loaded.pendingBrowserKey === leased.pendingBrowserKey;
    if (leftBrowser || leftCreate) return retireStaleBrowser(leased, loaded.leaseKind);
  }
  if (leased) return leased;
  const again = decideLease((await loadAccount(projectId, connectionId)).row, holder, kind, new Date());
  throw again.kind === 'busy' ? busyError(again.heldBy, again.until) : new BrowserAccountError(409, 'browser_account_busy', 'The account changed hands. Try again.');
}

async function retireStaleBrowser(row: AccountRow, previousKind: LeaseKind | null): Promise<AccountRow> {
  if (row.platinumBrowserId) {
    const browserId = row.platinumBrowserId;
    if (previousKind === 'agent' && row.platinumProfileId) await platinum.saveProfile(browserId, row.platinumProfileId).catch(() => null);
    const usage = await platinum.getBrowser(browserId).then((b) => b?.usage ?? null).catch(() => null);
    await platinum.deleteBrowser(browserId);
    await closeRun(browserId, 'lease_ended', usage);
  }
  if (row.pendingBrowserKey) await deleteStrayBrowsers(row, null);
  return updateAccount(row.browserAccountId, { platinumBrowserId: null, pendingBrowserKey: null });
}

async function ensureProfile(row: AccountRow): Promise<AccountRow> {
  if (row.platinumProfileId) return row;
  const profile = await platinum.createProfile({ name: `kortix-${row.browserAccountId}`, metadata: platinumMetadata(row) });
  return updateAccount(row.browserAccountId, { platinumProfileId: profile.id });
}

/**
 * Open (or reopen) the account's sign-in browser for a person: the same
 * profile, machine and network exit the agents use, on the sign-in page,
 * behind a `control` live link only this person gets. Answers `starting` while
 * Platinum starts the browser; calling it again picks the same browser up.
 */
export async function startConnect(input: { projectId: string; connectionId: string; userId: string }): Promise<ConnectLink> {
  requireBrowsers();
  const { row: loaded } = await loadAccount(input.projectId, input.connectionId);
  const holder = `user:${input.userId}`;
  const decision = decideLease(loaded, holder, 'connect', new Date());
  if (decision.kind === 'mine' && decision.browserId) {
    // The sign-in page first (a browser Platinum restarted comes back on a blank tab): a control link has no address bar.
    const startUrl = loaded.startUrl;
    const onPage = await platinum
      .mintCdpUrl(decision.browserId, 120)
      .then((cdp) => platinum.openPage(cdp.cdp_url, startUrl, OPEN_PAGE_WAIT_MS, { onlyIfBlank: true }))
      .then(() => true)
      .catch((error) => {
        logPlatformFailure('sign-in page not open yet', error);
        return false;
      });
    if (!onPage && !(await signInPageWaitedOut(decision.browserId))) return { status: 'starting', retry_after_ms: 3_000 };
    const link = await platinum.mintControlLink(decision.browserId, CONNECT_LEASE_MINUTES * 60).catch((error) => {
      if (platinum.notReadyYet(error)) return null;
      throw asAccountError(error);
    });
    if (!link) return { status: 'starting', retry_after_ms: 5_000 };
    return { status: 'ready', live_url: link.url, expires_at: link.expires_at };
  }
  // This person's sign-in browser is still starting: ask for it again, without taking a new lease.
  const continuing = decision.kind === 'mine' && !!loaded.pendingBrowserKey;
  if (!continuing) await requireFunded(loaded.accountId);
  let row = continuing ? loaded : await leaseOrBusy(input.projectId, input.connectionId, loaded, holder, 'connect', CONNECT_LEASE_MINUTES);
  try {
    row = await ensureProfile(row);
    const opened = await ensureBrowser(row, input.connectionId, 'connect', { sessionId: null, userId: input.userId }, CONNECT_WAIT_MS);
    if (!opened) return { status: 'starting', retry_after_ms: 3_000 };
    row = opened.row;
    // A control link has no address bar: the person gets the view once the sign-in page is open
    // (the next call retries it, the `mine` branch above).
    const browserId = opened.browser.id;
    const startUrl = row.startUrl;
    const onPage = await (opened.browser.cdp_url ? Promise.resolve(opened.browser.cdp_url) : platinum.mintCdpUrl(browserId, 120).then((c) => c.cdp_url))
      .then((cdpUrl) => platinum.openPage(cdpUrl, startUrl, OPEN_PAGE_WAIT_MS))
      .then(() => true)
      .catch((error) => {
        logPlatformFailure('sign-in page not open yet', error);
        return false;
      });
    if (!onPage) return { status: 'starting', retry_after_ms: 3_000 };
    // The browser exists from here on: a link Platinum cannot mint yet is retried
    // by the next call (the `mine` branch above), never a reason to tear it down.
    const link = await platinum.mintControlLink(opened.browser.id, CONNECT_LEASE_MINUTES * 60).catch((error) => {
      logPlatformFailure('live link not minted yet', error);
      return null;
    });
    if (!link) return { status: 'starting', retry_after_ms: 3_000 };
    return { status: 'ready', live_url: link.url, expires_at: link.expires_at };
  } catch (error) {
    logPlatformFailure('sign-in browser failed', error);
    await closeBrowser(row, 'connect_failed').catch(() => {});
    throw asAccountError(error);
  }
}

/** How long a sign-in browser may fail to open its page before the person gets the view anyway. */
const SIGN_IN_PAGE_PATIENCE_MS = 90_000;

/** The sign-in browser has run long enough that a page that will not open should not hold the person back. */
async function signInPageWaitedOut(browserId: string): Promise<boolean> {
  const run = await openRun(browserId);
  return !run || Date.now() - run.openedAt.getTime() > SIGN_IN_PAGE_PATIENCE_MS;
}

/** A Platinum failure in the log: its status and code, never a URL or a token. */
function logPlatformFailure(what: string, error: unknown): void {
  logger.warn(`[browser-connector] ${what}`, {
    status: error instanceof platinum.BrowserPlatformError ? error.status : null,
    code: error instanceof platinum.BrowserPlatformError ? error.code : null,
    error: error instanceof Error ? error.message.slice(0, 300) : String(error),
  });
}

/** The person pressed Done: save the browser into the profile, close it, mark the account connected. */
export async function completeConnect(input: { projectId: string; connectionId: string; userId: string }): Promise<{
  account: BrowserAccountView;
  saved: platinum.SavedProfile;
}> {
  const { row, connection } = await loadAccount(input.projectId, input.connectionId);
  const holder = `user:${input.userId}`;
  if (row.leaseKind !== 'connect' || row.leaseHolder !== holder || !row.platinumBrowserId || !row.platinumProfileId) {
    throw new BrowserAccountError(409, 'browser_account_no_sign_in', 'No sign-in is open for this account. Press Connect to start one.');
  }
  let saved: platinum.SavedProfile;
  try {
    saved = await platinum.saveProfile(row.platinumBrowserId, row.platinumProfileId);
  } catch (error) {
    throw asAccountError(error);
  }
  if (saved.cookie_count === 0) {
    throw new BrowserAccountError(422, 'browser_account_not_signed_in', 'The browser holds no sign-in yet. Sign in to the site in the window, then press Done.');
  }
  await closeBrowser(row, 'connected');
  const updated = await updateAccount(row.browserAccountId, { state: 'connected', stateReason: null, lastSavedAt: new Date() });
  // The account reads as signed in wherever connector accounts are listed.
  await ensureKortixAgentAccount({ projectId: row.projectId, connectorId: row.connectorId, connectionId: connection.connectionId, service: 'browser' });
  return { account: await viewOne(updated, connection, holder), saved };
}

/** The person closed the sign-in window. A first sign-in that never finished removes the account. */
export async function cancelConnect(input: { projectId: string; connectionId: string; userId: string }): Promise<{ account: BrowserAccountView | null }> {
  const { row, connection } = await loadAccount(input.projectId, input.connectionId);
  const holder = `user:${input.userId}`;
  let current = row;
  if (row.leaseKind === 'connect' && row.leaseHolder === holder) current = await closeBrowser(row, 'cancelled');
  if (current.state === 'connecting' && !current.lastSavedAt) {
    await deleteBrowserAccount({ projectId: input.projectId, connectionId: input.connectionId });
    return { account: null };
  }
  return { account: await viewOne(current, connection, holder) };
}

export interface UpdateSettingsResult {
  account: BrowserAccountView;
  /** Settings that give the site another machine or network address; non-empty on an account with a saved sign-in. */
  identity_changed: Array<'country' | 'os' | 'proxy'>;
  /** Settings apply when the account's next browser opens; an open browser keeps its own. */
  applies: 'next_open';
}

/**
 * Change an account's browser settings. They apply at the next open: an open
 * browser keeps the settings it was created with. A change of country, OS or
 * proxy on an account with a saved sign-in is reported (`identity_changed`):
 * the site sees another network address or machine and may ask to sign in again.
 */
export async function updateBrowserAccountSettings(input: {
  projectId: string;
  connectionId: string;
  userId: string;
  settings: unknown;
  euBoundary: boolean;
}): Promise<UpdateSettingsResult> {
  const { row, connection } = await loadAccount(input.projectId, input.connectionId);
  const before = accountSettings(row);
  const parsed = parseBrowserSettings(input.settings, { current: before, regions: await regionKeysFor(input.settings), euBoundary: input.euBoundary });
  if (!parsed.ok) throw settingsError(parsed);
  let next = parsed.settings;
  if (parsed.customProxy) {
    const secret = before.custom_proxy?.secret || proxySecretName(row.browserAccountId);
    await storeProxySecret({ projectId: row.projectId, name: secret, credentials: parsed.customProxy, userId: input.userId });
    next = { ...next, custom_proxy: { secret, server: next.custom_proxy!.server } };
  }
  const updated = await updateAccount(row.browserAccountId, settingsToStored(next));
  // Leaving the custom proxy removes its credentials.
  if (before.custom_proxy && next.proxy !== 'custom') await deleteProxySecret(row.projectId, before.custom_proxy.secret);
  const changed = identityChanges(before, next);
  return {
    account: await viewOne(updated, connection, `user:${input.userId}`),
    identity_changed: row.lastSavedAt ? changed : [],
    applies: 'next_open',
  };
}

/** Disconnect: delete the open browser and the Platinum profile, then the account. */
export async function deleteBrowserAccount(input: { projectId: string; connectionId: string }): Promise<void> {
  const { row } = await loadAccount(input.projectId, input.connectionId);
  await destroyPlatinumSide(row, 'deleted');
  const custom = accountSettings(row).custom_proxy;
  if (custom) await deleteProxySecret(row.projectId, custom.secret);
  await db.delete(browserAccounts).where(eq(browserAccounts.browserAccountId, row.browserAccountId));
  await revokeConnections(eq(connectorConnections.connectionId, input.connectionId), {
    set: { isDefault: false },
    metadata: { revokedReason: 'browser_account_removed' },
  });
}

/** Delete everything the account holds in Platinum. Each step tolerates "already gone". */
export async function destroyPlatinumSide(row: AccountRow, reason: string): Promise<void> {
  if (row.platinumBrowserId) {
    const browserId = row.platinumBrowserId;
    const usage = await platinum.getBrowser(browserId).then((b) => b?.usage ?? null).catch(() => null);
    await platinum.deleteBrowser(browserId);
    await closeRun(browserId, reason, usage);
  }
  await deleteStrayBrowsers(row, null);
  if (row.platinumProfileId) await platinum.deleteProfile(row.platinumProfileId);
}

export interface BrowserAccountOwner {
  connectionId: string;
  ownerType: ConnectionRow['ownerType'];
  ownerId: string | null;
}

/** Every live account of the workspace's Browser connector, with its owner. */
export async function browserAccountOwners(projectId: string): Promise<BrowserAccountOwner[]> {
  const rows = await db
    .select({
      connectionId: connectorConnections.connectionId,
      ownerType: connectorConnections.ownerType,
      ownerId: connectorConnections.ownerId,
      providerType: connectors.providerType,
      config: connectors.config,
    })
    .from(connectorConnections)
    .innerJoin(connectors, eq(connectors.connectorId, connectorConnections.connectorId))
    .where(and(eq(connectorConnections.projectId, projectId), sql`${connectorConnections.status} <> 'revoked'`));
  return rows
    .filter((r) => r.providerType === 'mcp' && kortixAgentServiceForUrl(String((r.config as { url?: unknown } | null)?.url ?? '')) === 'browser')
    .map(({ connectionId, ownerType, ownerId }) => ({ connectionId, ownerType, ownerId }));
}

/** The Browser accounts of a workspace a person may see (`connectionIds` from {@link browserAccountOwners}, filtered by the route). */
export async function listBrowserAccounts(projectId: string, connectionIds: readonly string[], viewerUserId: string | null): Promise<BrowserAccountView[]> {
  if (connectionIds.length === 0) return [];
  const rows = await db
    .select({ row: browserAccounts, connection: connectorConnections })
    .from(browserAccounts)
    .innerJoin(connectorConnections, eq(connectorConnections.connectionId, browserAccounts.connectionId))
    .where(
      and(
        eq(browserAccounts.projectId, projectId),
        inArray(browserAccounts.connectionId, [...connectionIds]),
        sql`${connectorConnections.status} <> 'revoked'`,
      ),
    );
  const usage = await usageForAccounts(rows.map((r) => r.row.browserAccountId));
  const holder = viewerUserId ? `user:${viewerUserId}` : null;
  return rows
    .map(({ row, connection }) => view(row, connection, holder, usage.get(row.browserAccountId) ?? NO_USAGE))
    .sort((a, b) => a.label.localeCompare(b.label));
}

export async function getBrowserAccountView(projectId: string, connectionId: string, viewerUserId: string | null): Promise<BrowserAccountView> {
  const { row, connection } = await loadAccount(projectId, connectionId);
  return viewOne(row, connection, viewerUserId ? `user:${viewerUserId}` : null);
}

// ─── an agent uses it ──────────────────────────────────────────────────────

export interface OpenResult {
  account: string;
  site: string;
  state: AccountRow['state'];
  lease_expires_at: string;
  reused: boolean;
  cdp_url: string;
  cdp_url_expires_at: string;
}

/** The browser is paused (or pausing): its idle timeout stopped it. Unknown counts as not paused. */
async function browserPaused(browserId: string): Promise<boolean> {
  const browser = await platinum.getBrowser(browserId).catch(() => null);
  return browser?.status === 'paused' || browser?.status === 'pausing';
}

function callerHolder(caller: BrowserCaller): string {
  const holder = holderFor(caller);
  if (!holder) throw new BrowserAccountError(403, 'browser_account_no_caller', 'Open a Browser account from a Kortix session.');
  return holder;
}

/** Open the account's browser for this caller (or hand back the one it holds, with a fresh CDP URL). */
export async function openForCaller(input: { projectId: string; connectionId: string; caller: BrowserCaller; minutes?: unknown }): Promise<OpenResult> {
  requireBrowsers();
  const { row: loaded, connection } = await loadAccount(input.projectId, input.connectionId);
  if (loaded.state === 'connecting' || !loaded.platinumProfileId) {
    throw new BrowserAccountError(
      409,
      'browser_account_not_connected',
      `Nobody has signed in to “${connection.label}” yet. Ask the person to connect it: ${personUrl(input.projectId, input.connectionId)}`,
    );
  }
  const holder = callerHolder(input.caller);
  const minutes = agentLeaseMinutes(input.minutes, accountSettings(loaded).max_minutes);
  const decision = decideLease(loaded, holder, 'agent', new Date());
  // A new browser needs a funded workspace; the holder's running browser (or its create still starting) does not.
  // One its idle timeout paused does: connecting to it resumes it, and its compute is charged again.
  const holdsBrowser = decision.kind === 'mine' && (loaded.platinumBrowserId || loaded.pendingBrowserKey);
  if (!holdsBrowser || (loaded.platinumBrowserId && (await browserPaused(loaded.platinumBrowserId)))) await requireFunded(loaded.accountId);
  const leased = await leaseOrBusy(input.projectId, input.connectionId, loaded, holder, 'agent', minutes);
  const base = { account: connection.label, site: leased.siteOrigin, state: leased.state, lease_expires_at: leased.leaseExpiresAt!.toISOString() };
  const reuse = decision.kind === 'mine' && leased.platinumBrowserId ? leased.platinumBrowserId : null;
  try {
    if (reuse) {
      const cdp = await platinum.mintCdpUrl(reuse, minutes * 60).catch((error) => {
        if (!platinum.notReadyYet(error)) throw error;
        throw new BrowserAccountError(409, 'browser_account_starting', 'The account’s browser is restarting. Call open again in 15 seconds: you get this same browser.', {
          retry_after_seconds: 15,
        });
      });
      await updateAccount(leased.browserAccountId, { lastUsedAt: new Date() });
      const runId = await openRunId(reuse);
      if (runId) await meterBrowserAlive(runId);
      return { ...base, reused: true, cdp_url: cdp.cdp_url, cdp_url_expires_at: cdp.expires_at };
    }
    const opened = await ensureBrowser(leased, input.connectionId, 'agent', input.caller, AGENT_WAIT_MS);
    if (!opened) {
      throw new BrowserAccountError(
        409,
        'browser_account_starting',
        'The account’s browser is still starting (a cold start can take a minute). Call open again in 15 seconds: you get this same browser.',
        { retry_after_seconds: 15 },
      );
    }
    const browser = opened.browser;
    // The create's own URL lasts an hour; a longer lease gets one that lasts it.
    const cdp =
      minutes > 60 || !browser.cdp_url
        ? await platinum.mintCdpUrl(browser.id, minutes * 60)
        : { cdp_url: browser.cdp_url, expires_at: browser.cdp_url_expires_at ?? '' };
    return { ...base, reused: false, cdp_url: cdp.cdp_url, cdp_url_expires_at: cdp.expires_at };
  } catch (error) {
    // A browser still starting keeps its lease and key; any other failure hands the lease back.
    if (!(error instanceof BrowserAccountError)) logPlatformFailure('agent browser failed', error);
    if (!reuse && !(error instanceof BrowserAccountError && error.code === 'browser_account_starting')) {
      const current = (await loadAccount(input.projectId, input.connectionId)).row;
      await closeBrowser(current, 'open_failed').catch(() => {});
    }
    throw asAccountError(error);
  }
}

/** Save the browser into the account's profile and close it. */
export async function closeForCaller(input: { projectId: string; connectionId: string; caller: BrowserCaller; save?: boolean }): Promise<{
  closed: boolean;
  saved: { cookie_count: number } | null;
}> {
  const { row } = await loadAccount(input.projectId, input.connectionId);
  const holder = callerHolder(input.caller);
  const decision = decideLease(row, holder, 'agent', new Date());
  if (decision.kind === 'free') return { closed: false, saved: null };
  if (decision.kind === 'busy') throw new BrowserAccountError(409, 'browser_account_not_yours', 'This session did not open the account’s browser.');
  let saved: { cookie_count: number } | null = null;
  if (row.platinumBrowserId && row.platinumProfileId && input.save !== false) {
    saved = await platinum
      .saveProfile(row.platinumBrowserId, row.platinumProfileId)
      .then((s) => ({ cookie_count: s.cookie_count }))
      .catch((error) => {
        logger.warn('[browser-connector] save at close failed; the profile keeps its last save', { error: String(error) });
        return null;
      });
  }
  await closeBrowser(row, 'closed');
  if (saved) await updateAccount(row.browserAccountId, { lastSavedAt: new Date() });
  return { closed: true, saved };
}

/** What the agent needs to decide its next step. */
export async function statusForCaller(input: { projectId: string; connectionId: string; caller: BrowserCaller }): Promise<Record<string, unknown>> {
  const { row, connection } = await loadAccount(input.projectId, input.connectionId);
  const holder = holderFor(input.caller);
  const now = new Date();
  const live = !!row.leaseExpiresAt && row.leaseExpiresAt > now;
  const mine = live && holder !== null && row.leaseHolder === holder && row.leaseKind === 'agent';
  const settings = accountSettings(row);
  return {
    account: connection.label,
    site: row.siteOrigin,
    country: row.country,
    browser: {
      network: settings.proxy === 'managed' ? `residential (${settings.country})` : settings.proxy === 'custom' ? 'custom proxy' : 'direct',
      display: settings.display,
      os: settings.os,
      ...(settings.region ? { region: settings.region } : {}),
      max_minutes: settings.max_minutes,
      idle_minutes: settings.idle_minutes,
    },
    state: row.state,
    ...(row.stateReason ? { state_reason: row.stateReason } : {}),
    open: mine ? { by_you: true, lease_expires_at: row.leaseExpiresAt!.toISOString() } : live ? { by_you: false, until: row.leaseExpiresAt!.toISOString() } : null,
    last_saved_at: row.lastSavedAt?.toISOString() ?? null,
    person_url: personUrl(input.projectId, input.connectionId),
  };
}

/** The site showed its sign-in page: the account needs its person to connect it again. */
export async function reportSignedOut(input: { projectId: string; connectionId: string; caller: BrowserCaller; note?: unknown }): Promise<Record<string, unknown>> {
  const { row } = await loadAccount(input.projectId, input.connectionId);
  callerHolder(input.caller);
  const note = typeof input.note === 'string' ? input.note.trim().slice(0, 300) : '';
  await updateAccount(row.browserAccountId, { state: 'signed_out', stateReason: note || 'The site asked to sign in again.' });
  return {
    state: 'signed_out',
    person_url: personUrl(input.projectId, input.connectionId),
    next: 'Call close with save: false, then tell the person this account needs them to sign in again, with person_url.',
  };
}

// ─── errors ────────────────────────────────────────────────────────────────

/** A Platinum failure as a refusal the caller can read. */
export function asAccountError(error: unknown): Error {
  if (error instanceof BrowserAccountError) return error;
  if (error instanceof platinum.BrowserPlatformError) {
    if (error.code === 'residential_proxy_requires_payment' || error.code === 'residential_proxy_unavailable') {
      return new BrowserAccountError(402, 'browser_account_proxy_unavailable', 'The residential network is not available on this deployment’s Platinum plan.');
    }
    if (error.code === 'proxy_invalid' || error.code === 'proxy_auth_failed' || error.code === 'proxy_unreachable') {
      // The account's own proxy refused or did not answer: its settings need a person.
      return new BrowserAccountError(502, 'browser_account_proxy_failed', `The account’s custom proxy failed (${error.code}). Check its server and sign-in in the account’s settings.`);
    }
    if (error.status === 400 && error.code === 'bad_request') {
      // Platinum refused a setting Kortix accepted: say which, so a person can change it.
      return new BrowserAccountError(400, 'browser_account_settings_rejected', `The browser platform refused the account’s settings: ${error.message}`);
    }
    if (error.code === 'proxy_exit_unreachable') {
      // The account's residential session (one per profile and country) answers nothing.
      return new BrowserAccountError(502, 'browser_account_exit_unreachable', 'The account’s residential network address does not answer. Try again in a minute; if it keeps failing, reconnect the account.');
    }
    if (error.status === 429 || error.code === 'quota_exceeded' || error.code === 'pool_exceeded' || error.code === 'capacity') {
      return new BrowserAccountError(429, 'browser_account_capacity', 'No browser is free right now. Try again in a minute.');
    }
    return new BrowserAccountError(502, 'browser_account_platform_error', `The browser platform failed: ${error.message}`);
  }
  return error instanceof Error ? error : new Error(String(error));
}

// ─── the sweep's rows (./sweep.ts) ─────────────────────────────────────────

export async function sweepCandidates(limit = 50): Promise<{ expired: AccountRow[]; open: AccountRow[]; orphaned: AccountRow[] }> {
  const now = new Date();
  const expired = await db
    .select()
    .from(browserAccounts)
    .where(and(isNotNull(browserAccounts.leaseExpiresAt), lt(browserAccounts.leaseExpiresAt, now)))
    .limit(limit);
  const open = await db
    .select()
    .from(browserAccounts)
    .where(and(isNotNull(browserAccounts.platinumBrowserId), gte(browserAccounts.leaseExpiresAt, now)))
    .limit(limit);
  const orphaned = await db
    .select({ row: browserAccounts })
    .from(browserAccounts)
    .leftJoin(connectorConnections, eq(connectorConnections.connectionId, browserAccounts.connectionId))
    .where(or(isNull(browserAccounts.connectionId), eq(connectorConnections.status, 'revoked')))
    .limit(limit);
  return { expired, open, orphaned: orphaned.map((r) => r.row) };
}

export { closeBrowser as closeAccountBrowser, openRun as openBrowserRun, openRunId as openBrowserRunId, updateAccount as updateBrowserAccountRow };
