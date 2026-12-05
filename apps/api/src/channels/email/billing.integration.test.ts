// Managed email billing against a real PostgreSQL: each managed inbox's rent
// and each email charged through the real wallet into credit_ledger, once, at
// Resend's price. Nothing external is called.
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { connectorConnections, connectors, creditAccounts, creditLedger } from '@kortix/db';
import { and, asc, eq, sql } from 'drizzle-orm';

const confirmed = Boolean(
  process.env.TEST_DATABASE_URL &&
    process.env.KORTIX_TEST_DB_CONFIRM === 'I_UNDERSTAND_THIS_DELETES_TEST_DATA' &&
    process.env.INTERNAL_KORTIX_ENV !== 'prod',
);
const withDb = confirmed ? describe : describe.skip;

// Billing is a managed-deployment feature; config validates at import time.
Object.assign(process.env, {
  KORTIX_BILLING_INTERNAL_ENABLED: 'true',
  STRIPE_SECRET_KEY: 'sk_test_email_billing',
  STRIPE_WEBHOOK_SECRET: 'whsec_email_billing',
  KORTIX_URL: 'http://127.0.0.1:1',
  PLATINUM_API_KEY: 'email-billing-test',
  PLATINUM_API_URL: 'http://127.0.0.1:1',
});

const { db } = await import('../../shared/db');
const fixtures = await import('../../__tests__/helpers/integration-fixtures');
const { chargeManagedInboxEmail, emailInboxSpendRefusal, runEmailInboxRentSweep, startEmailInboxRent } = await import('./billing');

const DAY = 24 * 60 * 60 * 1000;
const seeded: Array<{ account_id: string; project_id: string }> = [];
let projectId: string;
let accountId: string;
let connectorId: string;

async function emailDebits() {
  return db
    .select({ amount: creditLedger.amount, key: creditLedger.idempotencyKey, description: creditLedger.description })
    .from(creditLedger)
    .where(and(eq(creditLedger.accountId, accountId), sql`${creditLedger.description} like 'Email%'`))
    .orderBy(asc(creditLedger.createdAt));
}

async function balance(): Promise<number> {
  const [row] = await db.select({ balance: creditAccounts.balance }).from(creditAccounts).where(eq(creditAccounts.accountId, accountId));
  return Number(row?.balance ?? NaN);
}

async function inbox(managed: boolean, metadata: Record<string, unknown> = {}): Promise<string> {
  const [row] = await db
    .insert(connectorConnections)
    .values({
      accountId,
      projectId,
      connectorId,
      label: `inbox-${crypto.randomUUID().slice(0, 6)}`,
      status: 'active',
      metadata: { inbox_id: `inb-${crypto.randomUUID()}`, email: 'agent.dev@kortixmail.com', managed, ...metadata },
    })
    .returning({ connectionId: connectorConnections.connectionId });
  return row!.connectionId;
}

async function rentOf(connectionId: string) {
  const [row] = await db.select({ metadata: connectorConnections.metadata }).from(connectorConnections).where(eq(connectorConnections.connectionId, connectionId));
  return (row?.metadata as { rent?: { period: number; next_at: string } }).rent ?? null;
}

beforeEach(async () => {
  if (!confirmed) return;
  const project = await fixtures.seedProject(`email-billing-${crypto.randomUUID().slice(0, 6)}`);
  seeded.push(project);
  projectId = project.project_id;
  accountId = project.account_id;
  await db.insert(creditAccounts).values({ accountId, tier: 'free', balance: '10', nonExpiringCredits: '10' });
  const [connector] = await db
    .insert(connectors)
    .values({ accountId, projectId, slug: 'kortix_email', name: 'Email', providerType: 'channel' })
    .returning({ connectorId: connectors.connectorId });
  connectorId = connector!.connectorId;
});

afterAll(async () => {
  if (!confirmed) return;
  for (const { project_id } of seeded) {
    await db.delete(connectorConnections).where(eq(connectorConnections.projectId, project_id));
    await db.delete(connectors).where(eq(connectors.projectId, project_id));
  }
  await fixtures.removeSeeded(seeded);
});

withDb('a managed email inbox is charged at Resend price', () => {
  test('rent: $1 at creation, then $1 at each 30-day anniversary, never twice for one period', async () => {
    const created = new Date('2026-12-05T12:00:00Z');
    const connectionId = await inbox(true);
    await startEmailInboxRent({ projectId, connectionId, email: 'agent.dev@kortixmail.com' }, created);
    expect(await rentOf(connectionId)).toEqual({ period: 1, next_at: new Date(created.getTime() + 30 * DAY).toISOString() });

    // Day 29: not due.
    await runEmailInboxRentSweep(new Date(created.getTime() + 29 * DAY));
    // Day 30: period 1, then a second sweep the same minute takes nothing more.
    const due = new Date(created.getTime() + 30 * DAY);
    expect(await runEmailInboxRentSweep(due)).toEqual({ rents: 1 });
    expect(await runEmailInboxRentSweep(due)).toEqual({ rents: 0 });

    const debits = await emailDebits();
    expect(debits.map((d) => [d.key, Math.abs(Number(d.amount)), d.description])).toEqual([
      [`email:rent:${connectionId}:0`, 1, 'Email inbox agent.dev@kortixmail.com, 30 days'],
      [`email:rent:${connectionId}:1`, 1, 'Email inbox agent.dev@kortixmail.com, 30 days'],
    ]);
    expect(await balance()).toBeCloseTo(8, 6);
    expect(await rentOf(connectionId)).toEqual({ period: 2, next_at: new Date(created.getTime() + 60 * DAY).toISOString() });
  });

  test('an inbox made before billing gets its first period on the next sweep; an own-key inbox is never charged', async () => {
    const managed = await inbox(true);
    await inbox(false);
    expect(await runEmailInboxRentSweep(new Date())).toEqual({ rents: 1 });
    expect((await emailDebits()).map((d) => d.key)).toEqual([`email:rent:${managed}:0`]);
  });

  test('each email costs $0.0009, once: a webhook retry of the same email takes nothing more', async () => {
    await chargeManagedInboxEmail({ projectId, inboxId: 'inb-1', emailId: `eml-in-${projectId}`, direction: 'received' });
    await chargeManagedInboxEmail({ projectId, inboxId: 'inb-1', emailId: `eml-in-${projectId}`, direction: 'received' });
    await chargeManagedInboxEmail({ projectId, inboxId: 'inb-1', emailId: `eml-out-${projectId}`, direction: 'sent' });

    const debits = await emailDebits();
    expect(debits.map((d) => [d.key, Math.abs(Number(d.amount)), d.description])).toEqual([
      [`email:message:eml-in-${projectId}`, 0.0009, 'Email: received'],
      [`email:message:eml-out-${projectId}`, 0.0009, 'Email: sent'],
    ]);
    expect(await balance()).toBeCloseTo(10 - 0.0018, 6);
  });

  test('a new managed inbox is refused when the wallet is empty', async () => {
    expect(await emailInboxSpendRefusal(projectId)).toBeNull();
    await db.update(creditAccounts).set({ balance: '0', nonExpiringCredits: '0' }).where(eq(creditAccounts.accountId, accountId));
    expect(await emailInboxSpendRefusal(projectId)).toBe('The workspace has no credits left. Add credits to create a Kortix inbox.');
  });
});
