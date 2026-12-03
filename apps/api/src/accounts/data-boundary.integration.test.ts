/**
 * Integration test (real Postgres): the EU data boundary cannot be bypassed by
 * a write.
 *
 * - The write guard (migration 20261202205151102) refuses a Composio or
 *   Pipedream connection, a connector that turns into one, a chat channel
 *   install, Files outside the home region, and a session sandbox outside the
 *   EU while the switch is on, whatever route writes the row.
 * - The turn-on (`enableAccountDataBoundary`) and a guarded write racing it
 *   are ordered by the account row lock: the write lands before the blocker
 *   read and the switch stays off, or it waits and is refused.
 * - The hosted-connect services refuse before any call to the provider.
 *
 * The race tests wait for a visible lock waiter, not for time: without the
 * lock on either side no waiter appears, and the test fails.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { accountMembers, chatInstalls, connectorConnections, connectors, drives, projectSessions, sessionSandboxes } from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { insertIntoView } from '../__tests__/helpers/compat-views';
import { removeSeeded, seedProject, seedSession, type SeededProject } from '../__tests__/helpers/integration-fixtures';
import { actorForUser } from '../iam/actor';
import {
  finalizeComposioConnect,
  finalizePipedreamConnect,
  startComposioConnect,
  startPipedreamConnect,
} from '../projects/lib/connection-hosted-connect';
import {
  accountDataBoundary,
  DataBoundaryError,
  dataBoundaryFeatureOfDatabaseError,
  enableAccountDataBoundary,
  setAccountDataBoundary,
} from './data-boundary';
import { deleteDataBoundarySessions } from './data-boundary-sessions';

let team: SeededProject;
let composioConnector: string;
let mcpConnector: string;

/** The feature the database refused the write for, or null when it was written. */
async function refusalOf(write: PromiseLike<unknown>): Promise<string | null> {
  try {
    await write;
    return null;
  } catch (error) {
    const feature = dataBoundaryFeatureOfDatabaseError(error);
    if (!feature) throw error;
    return feature;
  }
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

/** Resolves once a backend of this database waits on a lock (bounded at 10 s). */
async function lockWaiterAppears(): Promise<void> {
  for (let i = 0; i < 500; i++) {
    const rows = await db.execute<{ n: number }>(
      sql`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
    );
    if ((rows[0]?.n ?? 0) > 0) return;
    await Bun.sleep(20);
  }
  throw new Error('no statement waited on the account row lock');
}

const install = (workspaceId: string) =>
  db.insert(chatInstalls).values({ platform: 'slack', platformTeamId: workspaceId, projectId: team.project_id });

beforeAll(async () => {
  team = await seedProject('eudb-guard');
  const rows = await db
    .insert(connectors)
    .values([
      { accountId: team.account_id, projectId: team.project_id, slug: 'eudb-composio', name: 'Composio app', providerType: 'composio' },
      { accountId: team.account_id, projectId: team.project_id, slug: 'eudb-mcp', name: 'MCP app', providerType: 'mcp' },
    ])
    .returning({ connectorId: connectors.connectorId, providerType: connectors.providerType });
  composioConnector = rows.find((row) => row.providerType === 'composio')!.connectorId;
  mcpConnector = rows.find((row) => row.providerType === 'mcp')!.connectorId;
});

afterEach(async () => {
  await setAccountDataBoundary(team.account_id, null);
  await db.delete(chatInstalls).where(eq(chatInstalls.projectId, team.project_id));
  await db.delete(connectorConnections).where(eq(connectorConnections.accountId, team.account_id));
  await db.delete(drives).where(eq(drives.accountId, team.account_id));
  await db.delete(sessionSandboxes).where(eq(sessionSandboxes.accountId, team.account_id));
  await db.update(connectors).set({ providerType: 'mcp' }).where(eq(connectors.connectorId, mcpConnector));
});

afterAll(async () => {
  await db.delete(connectors).where(eq(connectors.accountId, team.account_id));
  await removeSeeded([team]);
});

const sandbox = (provider: 'platinum' | 'daytona', status: 'active' | 'stopped' | 'archived', metadata: Record<string, unknown> = {}) => {
  const sandboxId = crypto.randomUUID();
  return db
    .insert(sessionSandboxes)
    .values({ sandboxId, sessionId: sandboxId, accountId: team.account_id, projectId: team.project_id, provider, status, metadata })
    .returning({ sandboxId: sessionSandboxes.sandboxId });
};

const connection = (connectorId: string, label: string, status: 'active' | 'revoked') => ({
  accountId: team.account_id,
  projectId: team.project_id,
  connectorId,
  label,
  status,
});

describe('the write guard', () => {
  test('with the switch off, every row is written', async () => {
    expect(await refusalOf(install('T-off'))).toBeNull();
    expect(await refusalOf(db.insert(connectorConnections).values(connection(composioConnector, 'off', 'active')))).toBeNull();
    expect(
      await refusalOf(
        db.insert(drives).values({ accountId: team.account_id, kind: 'personal', name: 'off', platinumVolumeName: 'eudb-off', platinumVolumeRegion: 'us-east' }),
      ),
    ).toBeNull();
  });

  test('with the switch on, a channel install, a Composio connection and US Files are refused', async () => {
    await setAccountDataBoundary(team.account_id, 'eu');
    expect(await refusalOf(install('T-on'))).toBe('channels');
    expect(await refusalOf(db.insert(connectorConnections).values(connection(composioConnector, 'on', 'active')))).toBe('connectors');
    expect(
      await refusalOf(
        db.insert(drives).values({ accountId: team.account_id, kind: 'personal', name: 'us', platinumVolumeName: 'eudb-us', platinumVolumeRegion: 'us-east' }),
      ),
    ).toBe('sandbox_region');
    const left = await db.select().from(chatInstalls).where(eq(chatInstalls.projectId, team.project_id));
    expect(left).toHaveLength(0);
  });

  test('with the switch on, a revoked Composio account stays revoked: reactivating it is refused, revoking and renaming pass', async () => {
    const [revoked] = await db
      .insert(connectorConnections)
      .values(connection(composioConnector, 'kept', 'revoked'))
      .returning({ connectionId: connectorConnections.connectionId });
    await setAccountDataBoundary(team.account_id, 'eu');
    const byId = eq(connectorConnections.connectionId, revoked!.connectionId);
    expect(await refusalOf(db.update(connectorConnections).set({ label: 'renamed' }).where(byId))).toBeNull();
    expect(await refusalOf(db.update(connectorConnections).set({ status: 'active' }).where(byId))).toBe('connectors');
    const [row] = await db.select({ status: connectorConnections.status }).from(connectorConnections).where(byId);
    expect(row?.status).toBe('revoked');
  });

  test('with the switch on, a native connector and Files in the home region pass', async () => {
    await setAccountDataBoundary(team.account_id, 'eu');
    expect(await refusalOf(db.insert(connectorConnections).values(connection(mcpConnector, 'native', 'active')))).toBeNull();
    expect(
      await refusalOf(db.insert(drives).values({ accountId: team.account_id, kind: 'personal', name: 'home', platinumVolumeName: 'eudb-home' })),
    ).toBeNull();
  });
});

describe('the write guard: connectors and sandboxes', () => {
  test('with the switch on, a connector with a live connection cannot turn into a Composio one; with none it can', async () => {
    await db.insert(connectorConnections).values(connection(mcpConnector, 'live', 'active'));
    await setAccountDataBoundary(team.account_id, 'eu');
    const flip = () => db.update(connectors).set({ providerType: 'composio' }).where(eq(connectors.connectorId, mcpConnector));
    expect(await refusalOf(flip())).toBe('connectors');
    await db.update(connectorConnections).set({ status: 'revoked' }).where(eq(connectorConnections.connectorId, mcpConnector));
    expect(await refusalOf(flip())).toBeNull();
  });

  test('a connection written while a connector turns into a Composio one waits, then is refused', async () => {
    await setAccountDataBoundary(team.account_id, 'eu');
    const release = deferred();
    const flipped = deferred();
    const flipping = db.transaction(async (tx) => {
      await tx.update(connectors).set({ providerType: 'composio' }).where(eq(connectors.connectorId, mcpConnector));
      flipped.resolve();
      await release.promise;
    });
    await flipped.promise;
    const racing = refusalOf(db.insert(connectorConnections).values(connection(mcpConnector, 'racing', 'active')));
    try {
      await lockWaiterAppears();
    } finally {
      release.resolve();
    }
    await flipping;
    expect(await racing).toBe('connectors');
  });

  test('with the switch on, a sandbox outside the EU is refused; an EU sandbox and its ordinary writes pass', async () => {
    await setAccountDataBoundary(team.account_id, 'eu');
    expect(await refusalOf(sandbox('daytona', 'active'))).toBe('sandbox_provider');
    expect(await refusalOf(sandbox('platinum', 'active', { platinumRegion: 'us-east' }))).toBe('sandbox_region');
    const [eu] = await sandbox('platinum', 'active', { platinumRegion: 'eu-west' });
    const byId = eq(sessionSandboxes.sandboxId, eu!.sandboxId);
    expect(await refusalOf(db.update(sessionSandboxes).set({ status: 'stopped', metadata: { platinumRegion: 'eu-west', lease: 1 } }).where(byId))).toBeNull();
    expect(await refusalOf(db.update(sessionSandboxes).set({ metadata: { platinumRegion: 'us-east' } }).where(byId))).toBe('sandbox_region');
    expect(await refusalOf(db.update(sessionSandboxes).set({ provider: 'daytona' }).where(byId))).toBe('sandbox_provider');
  });
});

describe('the turn-on', () => {
  test('a session sandbox outside the EU blocks it until the session is deleted', async () => {
    const [box] = await sandbox('daytona', 'stopped');
    await sandbox('platinum', 'archived', { platinumRegion: 'us-east' });
    await sandbox('platinum', 'active', { platinumRegion: 'eu-west' });
    const blocked = await enableAccountDataBoundary(team.account_id);
    expect(blocked.blockers).toHaveLength(1);
    expect(blocked.blockers[0]).toMatchObject({ id: 'sandbox' });
    expect(blocked.blockers[0]!.message).toContain('Daytona: 1');
    // Named by count and place: no session id, no title.
    expect(blocked.blockers[0]!.count).toBe(1);
    expect(blocked.blockers[0]!.message).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
    expect(await accountDataBoundary(team.account_id)).toBeNull();
    // Deleting the session archives its sandbox row.
    await db.update(sessionSandboxes).set({ status: 'archived' }).where(eq(sessionSandboxes.sandboxId, box!.sandboxId));
    expect((await enableAccountDataBoundary(team.account_id)).blockers).toEqual([]);
    expect(await accountDataBoundary(team.account_id)).toBe('eu');
  });

  test('an existing channel install blocks it, and the switch stays off', async () => {
    await install('T-existing');
    const result = await enableAccountDataBoundary(team.account_id);
    expect(result.blockers.map((blocker) => blocker.id)).toEqual(['channel']);
    expect(await accountDataBoundary(team.account_id)).toBeNull();
  });

  test('an install that starts while the turn-on holds the lock waits, then is refused', async () => {
    const release = deferred();
    const locked = deferred();
    // The turn-on's shape: lock the row, read, write, commit.
    const turnOn = db.transaction(async (tx) => {
      await tx.execute(sql`select data_boundary from kortix.accounts where account_id = ${team.account_id} for update`);
      locked.resolve();
      await release.promise;
      await tx.execute(sql`update kortix.accounts set data_boundary = 'eu' where account_id = ${team.account_id}`);
    });
    await locked.promise;
    const racing = refusalOf(install('T-racing'));
    await lockWaiterAppears();
    release.resolve();
    await turnOn;
    expect(await racing).toBe('channels');
    expect(await accountDataBoundary(team.account_id)).toBe('eu');
  });

  test('a turn-on that starts while an install is uncommitted waits, then sees it and stays off', async () => {
    const release = deferred();
    const inserted = deferred();
    const installing = db.transaction(async (tx) => {
      await tx.insert(chatInstalls).values({ platform: 'slack', platformTeamId: 'T-first', projectId: team.project_id });
      inserted.resolve();
      await release.promise;
    });
    await inserted.promise;
    const turnOn = enableAccountDataBoundary(team.account_id);
    await lockWaiterAppears();
    release.resolve();
    await installing;
    const result = await turnOn;
    expect(result.blockers.map((blocker) => blocker.id)).toEqual(['channel']);
    expect(await accountDataBoundary(team.account_id)).toBeNull();
  });

  test('with nothing in the way, it turns on', async () => {
    const result = await enableAccountDataBoundary(team.account_id);
    expect(result).toEqual({ before: null, blockers: [] });
    expect(await accountDataBoundary(team.account_id)).toBe('eu');
  });
});

describe('the hosted-connect services', () => {
  test('refuse an account inside the boundary before any call to Composio or Pipedream', async () => {
    await setAccountDataBoundary(team.account_id, 'eu');
    const row = {
      connectorAlias: 'eudb-composio',
      connectorId: composioConnector,
      metadata: {},
    } as unknown as Parameters<typeof startComposioConnect>[2];
    const calls: Array<() => Promise<unknown>> = [
      () => startComposioConnect(team.project_id, crypto.randomUUID(), row, 'gmail', {}),
      () => finalizeComposioConnect(team.project_id, crypto.randomUUID(), row, 'gmail'),
      () => startPipedreamConnect(team.project_id, crypto.randomUUID(), row, 'gmail', {}),
      () => finalizePipedreamConnect(team.project_id, crypto.randomUUID(), row, 'gmail', crypto.randomUUID()),
    ];
    for (const call of calls) {
      const error = await call().then(() => null, (err: unknown) => err);
      expect(error).toBeInstanceOf(DataBoundaryError);
      expect((error as DataBoundaryError).body.feature).toBe('connectors');
    }
    const written = await db
      .select()
      .from(connectorConnections)
      .where(and(eq(connectorConnections.accountId, team.account_id), eq(connectorConnections.connectorId, composioConnector)));
    expect(written).toHaveLength(0);
  });
});

describe('Delete sessions: the sessions that keep a sandbox outside the EU', () => {
  const admin = crypto.randomUUID();
  const member = crypto.randomUUID();
  /** A session of `createdBy` with a stopped Daytona sandbox: one `sandbox` blocker item. */
  const foreignSession = async (createdBy: string) => {
    const sessionId = await seedSession(team, createdBy);
    await db.insert(sessionSandboxes).values({
      sandboxId: crypto.randomUUID(),
      sessionId,
      accountId: team.account_id,
      projectId: team.project_id,
      provider: 'daytona',
      status: 'stopped',
      metadata: {},
    });
    return sessionId;
  };
  const tombstoned = async (sessionId: string) => {
    const [row] = await db.select({ metadata: projectSessions.metadata }).from(projectSessions).where(eq(projectSessions.sessionId, sessionId));
    return typeof (row?.metadata as { deletedAt?: unknown } | null)?.deletedAt === 'string';
  };
  const sandboxBlocker = async () =>
    (await enableAccountDataBoundary(team.account_id)).blockers.find((blocker) => blocker.id === 'sandbox');

  beforeAll(async () => {
    await insertIntoView(db, accountMembers, { userId: admin, accountId: team.account_id, accountRole: 'admin' });
    await insertIntoView(db, accountMembers, { userId: member, accountId: team.account_id, accountRole: 'member' });
  });

  test('a member deletes only their own sessions; an admin deletes the rest; then the switch turns on', async () => {
    const adminSession = await foreignSession(admin);
    const memberSession = await foreignSession(member);

    const byMember = await deleteDataBoundarySessions(actorForUser(member, team.account_id), team.account_id);
    expect(byMember).toEqual({ deleted: [memberSession], notAllowed: 1, failed: 0 });
    expect([await tombstoned(memberSession), await tombstoned(adminSession)]).toEqual([true, false]);
    expect((await sandboxBlocker())?.count).toBe(1);

    const secondMemberSession = await foreignSession(member);
    const byAdmin = await deleteDataBoundarySessions(actorForUser(admin, team.account_id), team.account_id);
    expect(byAdmin.deleted.sort()).toEqual([adminSession, secondMemberSession].sort());
    expect([byAdmin.notAllowed, byAdmin.failed]).toEqual([0, 0]);
    expect(await tombstoned(secondMemberSession)).toBe(true);

    expect((await enableAccountDataBoundary(team.account_id)).blockers).toEqual([]);
    expect(await accountDataBoundary(team.account_id)).toBe('eu');
  });

  test('a session creator with no access to the workspace may not delete it: ownership alone is not enough', async () => {
    await setAccountDataBoundary(team.account_id, null);
    const outsider = crypto.randomUUID();
    const session = await foreignSession(outsider);

    const byCreator = await deleteDataBoundarySessions(actorForUser(outsider, team.account_id), team.account_id);
    expect(byCreator).toEqual({ deleted: [], notAllowed: 1, failed: 0 });
    expect(await tombstoned(session)).toBe(false);

    const byAdmin = await deleteDataBoundarySessions(actorForUser(admin, team.account_id), team.account_id);
    expect(byAdmin).toEqual({ deleted: [session], notAllowed: 0, failed: 0 });
  });

  test('nothing to delete: an EU sandbox and an archived one stay as they are', async () => {
    await sandbox('platinum', 'active', { platinumRegion: 'eu-west' });
    await sandbox('daytona', 'archived');
    expect(await deleteDataBoundarySessions(actorForUser(admin, team.account_id), team.account_id)).toEqual({
      deleted: [],
      notAllowed: 0,
      failed: 0,
    });
  });
});

describe('the blocker names a connector as people know it', () => {
  test('a Pipedream connection stored as "google_drive" reads "Google Drive"', async () => {
    const [drive] = await db
      .insert(connectors)
      .values({ accountId: team.account_id, projectId: team.project_id, slug: 'eudb-gdrive', name: 'google_drive', providerType: 'pipedream' })
      .returning({ connectorId: connectors.connectorId });
    await db.insert(connectorConnections).values(connection(drive!.connectorId, 'gdrive', 'active'));
    const { blockers } = await enableAccountDataBoundary(team.account_id);
    expect(blockers.map((blocker) => blocker.message)).toContain(
      'The connector "Google Drive" is connected through Pipedream, which runs outside the EU. Disconnect it first.',
    );
  });
});
