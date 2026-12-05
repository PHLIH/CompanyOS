// Phone billing against a real PostgreSQL: Telnyx's charges passed through
// 1:1 to the workspace that holds the number, through the real wallet into
// credit_ledger, once. Usage comes from Telnyx's detail records, a number's own
// charges from its monthly charges breakdown. Telnyx is a fake HTTP server for
// the parsing tests and a fake feed for the rest.
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { connectorConnections, connectors, creditAccounts, creditLedger, phoneCalls, phoneMessages, phoneUsageCharges } from '@kortix/db';
import { and, asc, eq, sql } from 'drizzle-orm';

const confirmed = Boolean(
  process.env.TEST_DATABASE_URL &&
    process.env.KORTIX_TEST_DB_CONFIRM === 'I_UNDERSTAND_THIS_DELETES_TEST_DATA' &&
    process.env.INTERNAL_KORTIX_ENV !== 'prod',
);
const withDb = confirmed ? describe : describe.skip;

/** The fake Telnyx: pages of detail records and a monthly charges breakdown, as Telnyx serves them. */
const telnyxPages: Record<string, Array<Array<Record<string, unknown>>>> = {};
let breakdown: Array<{ tn: string; services: Array<{ name: string; cost_type: string; cost: string }> }> = [];
const fakeTelnyx = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === '/v2/charges_breakdown') return Response.json({ results: breakdown });
    const pages = telnyxPages[url.searchParams.get('filter[record_type]') ?? ''] ?? [[]];
    const page = Number(url.searchParams.get('page[number]') ?? 1);
    return Response.json({ data: pages[page - 1] ?? [], meta: { total_pages: pages.length, page_number: page } });
  },
});

// Billing is a managed-deployment feature; config validates at import time.
Object.assign(process.env, {
  KORTIX_BILLING_INTERNAL_ENABLED: 'true',
  STRIPE_SECRET_KEY: 'sk_test_phone_billing',
  STRIPE_WEBHOOK_SECRET: 'whsec_phone_billing',
  KORTIX_URL: 'http://127.0.0.1:1',
  PLATINUM_API_KEY: 'phone-billing-test',
  PLATINUM_API_URL: 'http://127.0.0.1:1',
  TELNYX_API_URL: `http://127.0.0.1:${fakeTelnyx.port}/v2`,
  TELNYX_API_KEY: 'KEY_phone_billing_test',
  TELNYX_MESSAGING_PROFILE_ID: 'mp-kortix',
  TELNYX_CALL_CONTROL_APP_ID: 'cc-kortix',
  TELNYX_PUBLIC_KEY: 'unused',
});

const { db } = await import('../../shared/db');
const fixtures = await import('../../__tests__/helpers/integration-fixtures');
const { runPhoneUsageSweep, settlePhoneNumberCharges } = await import('./billing');
const { listTelnyxDetailRecords, listTelnyxNumberCharges } = await import('./telnyx-api');
type Record_ = import('./telnyx-api').TelnyxDetailRecord;

const PERSON = '+14155550199';
/** Each test's own numbers: a number has one holder, and an earlier test's rows stay until the end. */
let NUMBER: string;
const num = (n: number) => `${NUMBER.slice(0, -1)}${n}`;
const MONTH = '2026-12';

const seeded: Array<{ account_id: string; project_id: string }> = [];
let projectId: string;
let accountId: string;
let connectorId: string;
let connectionId: string;
let feed: Partial<Record<Record_['recordType'], Record_[]>>;
const listRecords = async (type: Record_['recordType']) => feed[type] ?? [];
let monthTotals: Map<string, number>;
const listNumberCharges = async () => monthTotals;

const record = (over: Partial<Record_> & Pick<Record_, 'id' | 'recordType' | 'cost'>): Record_ => ({
  occurredAt: '2026-12-02T16:00:00.000Z',
  messageId: null,
  callLegId: null,
  callSessionId: null,
  callControlId: null,
  direction: null,
  from: null,
  to: null,
  ...over,
});

async function phoneDebits() {
  return db
    .select({ amount: creditLedger.amount, key: creditLedger.idempotencyKey, description: creditLedger.description })
    .from(creditLedger)
    .where(and(eq(creditLedger.accountId, accountId), sql`${creditLedger.description} like 'Phone:%'`))
    .orderBy(asc(creditLedger.createdAt));
}

async function balance(): Promise<number> {
  const [row] = await db.select({ balance: creditAccounts.balance }).from(creditAccounts).where(eq(creditAccounts.accountId, accountId));
  return Number(row?.balance ?? NaN);
}

/** A number row of the workspace: Kortix's account unless `managed: false`. */
async function numberRow(input: { phoneNumber: string; managed?: boolean; status?: 'active' | 'revoked'; createdAt?: Date; metadata?: Record<string, unknown> }) {
  const [row] = await db
    .insert(connectorConnections)
    .values({
      accountId,
      projectId,
      connectorId,
      ownerType: 'project',
      status: input.status ?? 'active',
      label: input.phoneNumber,
      isDefault: false,
      createdAt: input.createdAt ?? new Date('2026-12-01T00:00:00Z'),
      metadata: { phone_number: input.phoneNumber, number_id: `n-${crypto.randomUUID()}`, managed: input.managed ?? true, ...input.metadata },
    })
    .returning({ connectionId: connectorConnections.connectionId });
  return row!.connectionId;
}

beforeEach(async () => {
  if (!confirmed) return;
  const project = await fixtures.seedProject(`phone-billing-${crypto.randomUUID().slice(0, 6)}`);
  seeded.push(project);
  projectId = project.project_id;
  accountId = project.account_id;
  await db.insert(creditAccounts).values({ accountId, tier: 'free', balance: '10', nonExpiringCredits: '10' });
  const [connector] = await db
    .insert(connectors)
    .values({ accountId, projectId, slug: 'kortix_phone', name: 'Phone', providerType: 'channel', config: { platform: 'phone' } })
    .returning({ connectorId: connectors.connectorId });
  connectorId = connector!.connectorId;
  NUMBER = `+1415${String(Math.floor(Math.random() * 1e6)).padStart(6, '0')}0`;
  connectionId = await numberRow({ phoneNumber: NUMBER });
  await db.insert(phoneMessages).values({
    projectId,
    connectionId,
    number: NUMBER,
    counterpart: PERSON,
    direction: 'outbound',
    providerMessageId: `msg-${projectId}`,
    status: 'delivered',
  });
  await db.insert(phoneCalls).values({
    projectId,
    connectionId,
    number: NUMBER,
    counterpart: PERSON,
    direction: 'inbound',
    mode: 'agent',
    status: 'ended',
    callControlId: `cc-${projectId}`,
    callSessionId: `session-${projectId}`,
    callLegId: `leg-${projectId}`,
  });
  feed = {};
  monthTotals = new Map();
});

afterAll(async () => {
  fakeTelnyx.stop(true);
  if (!confirmed) return;
  for (const { project_id } of seeded) {
    await db.delete(phoneUsageCharges).where(eq(phoneUsageCharges.projectId, project_id));
    await db.delete(phoneCalls).where(eq(phoneCalls.projectId, project_id));
    await db.delete(phoneMessages).where(eq(phoneMessages.projectId, project_id));
    await db.delete(connectorConnections).where(eq(connectorConnections.projectId, project_id));
    await db.delete(connectors).where(eq(connectors.projectId, project_id));
  }
  await fixtures.removeSeeded(seeded);
});

describe("reading Telnyx's charges", () => {
  test('a record costs what Telnyx bills (`cost`, not the finer `cost5d`), every page is read, and a leg-id record keeps its leg and numbers', async () => {
    telnyxPages['speech-to-text'] = [
      [{ id: 'stt-1', cost: '0.0043', cost5d: '0.00425', call_session_id: 's1', call_leg_id: 'l1' }],
      [{ id: 'stt-2', cost: '0.0038', cost5d: '0.00375', call_session_id: 's2', call_leg_id: 'l2' }],
      [{ id: 'stt-3', cost: '0.0075', cost5d: '0.00750', call_session_id: 's3', call_leg_id: 'l3' }],
    ];
    telnyxPages['sip-trunking'] = [[{ id: 'leg-9', cost: '0.0032', telnyx_session_id: 's9', call_control_id: 'v3:cc9', cli: '+14155550100', cld: '442079460958', direction: 'outbound' }]];

    const stt = await listTelnyxDetailRecords('speech-to-text', ['today']);
    expect(stt.map((r) => [r.id, r.cost])).toEqual([['stt-1', 0.0043], ['stt-2', 0.0038], ['stt-3', 0.0075]]);
    const [sip] = await listTelnyxDetailRecords('sip-trunking', ['today']);
    expect(sip).toMatchObject({ callLegId: 'leg-9', callSessionId: 's9', callControlId: 'v3:cc9', direction: 'outbound', from: '+14155550100', to: '+442079460958' });
  });

  test("a number's month is the sum of its charges, which Telnyx lists as negative amounts", async () => {
    breakdown = [
      {
        tn: '+14155550100',
        services: [
          { name: 'numbers', cost_type: 'otc', cost: '-1.00000' },
          { name: 'numbers', cost_type: 'partial-mrc', cost: '-0.93548' },
          { name: 'SMS', cost_type: 'partial-mrc', cost: '-0.09355' },
          { name: 'high-definition-voice', cost_type: 'partial-mrc', cost: '0.00000' },
        ],
      },
    ];
    expect([...(await listTelnyxNumberCharges(MONTH))]).toEqual([['+14155550100', 2.02903]]);
  });
});

withDb('phone usage is charged 1:1 from Telnyx detail records', () => {
  test("each record is debited at Telnyx's exact cost, to the workspace whose message or call it is", async () => {
    feed = {
      messaging: [record({ id: `rec-msg-${projectId}`, recordType: 'messaging', cost: 0.012, messageId: `msg-${projectId}` })],
      'call-control': [record({ id: `rec-cc-${projectId}`, recordType: 'call-control', cost: 0.002, callLegId: `leg-${projectId}` })],
      'media-streaming': [record({ id: `rec-ms-${projectId}`, recordType: 'media-streaming', cost: 0.0009, callControlId: `cc-${projectId}` })],
      'speech-to-text': [record({ id: `rec-stt-${projectId}`, recordType: 'speech-to-text', cost: 0.01125, callSessionId: `session-${projectId}` })],
    };
    const result = await runPhoneUsageSweep(new Date('2026-12-02T17:00:00Z'), listRecords, ['today'], [], listNumberCharges);

    expect(result.charged).toBe(4);
    const debits = await phoneDebits();
    expect(debits.map((d) => [d.key, Math.abs(Number(d.amount))])).toEqual([
      [`phone:messaging:rec-msg-${projectId}`, 0.012],
      [`phone:call-control:rec-cc-${projectId}`, 0.002],
      [`phone:media-streaming:rec-ms-${projectId}`, 0.0009],
      [`phone:speech-to-text:rec-stt-${projectId}`, 0.01125],
    ]);
    expect(await balance()).toBeCloseTo(10 - 0.02615, 8);
  });

  test("a call leg's records share its id and are each charged: control fee, carrier minutes, speech, voicemail detection, recording", async () => {
    const leg = `leg-${projectId}`;
    feed = {
      'call-control': [record({ id: leg, recordType: 'call-control', cost: 0.002, callLegId: leg })],
      'sip-trunking': [record({ id: leg, recordType: 'sip-trunking', cost: 0.0032, callControlId: `cc-${projectId}` })],
      'text-to-speech': [record({ id: leg, recordType: 'text-to-speech', cost: 0.000348, callLegId: leg })],
      amd: [record({ id: leg, recordType: 'amd', cost: 0.002, callLegId: leg })],
      recording: [record({ id: leg, recordType: 'recording', cost: 0.0025, callLegId: leg })],
    };
    expect((await runPhoneUsageSweep(new Date(), listRecords, ['today'], [], listNumberCharges)).charged).toBe(5);
    expect((await runPhoneUsageSweep(new Date(), listRecords, ['today'], [], listNumberCharges)).charged).toBe(0);

    expect((await phoneDebits()).map((d) => [d.key, d.description])).toEqual([
      [`phone:call-control:${leg}`, 'Phone: call control'],
      [`phone:sip-trunking:${leg}`, 'Phone: call minutes'],
      [`phone:text-to-speech:${leg}`, 'Phone: call speech'],
      [`phone:amd:${leg}`, 'Phone: voicemail detection'],
      [`phone:recording:${leg}`, 'Phone: call recording'],
    ]);
    expect(await balance()).toBeCloseTo(10 - 0.010048, 8);
  });

  test('a record no row names (a refused call) is charged to the holder of the number on our side, only if it held the number then', async () => {
    feed = {
      'call-control': [
        record({ id: `refused-${projectId}`, recordType: 'call-control', cost: 0.002, direction: 'inbound', from: PERSON, to: NUMBER, occurredAt: '2026-12-03T10:00:00Z' }),
        record({ id: `before-${projectId}`, recordType: 'call-control', cost: 0.002, direction: 'inbound', from: PERSON, to: NUMBER, occurredAt: '2026-11-20T10:00:00Z' }),
        record({ id: `theirs-${projectId}`, recordType: 'call-control', cost: 0.002, direction: 'inbound', from: NUMBER, to: PERSON, occurredAt: '2026-12-03T10:00:00Z' }),
      ],
    };
    const result = await runPhoneUsageSweep(new Date(), listRecords, ['today'], [], listNumberCharges);

    expect(result).toMatchObject({ charged: 1, unmatched: 2 });
    expect((await phoneDebits()).map((d) => d.key)).toEqual([`phone:call-control:refused-${projectId}`]);
  });

  test("a number on the workspace's own Telnyx account is never charged: Telnyx bills that account", async () => {
    const own = await numberRow({ phoneNumber: num(1), managed: false });
    await db.insert(phoneMessages).values({ projectId, connectionId: own, number: num(1), counterpart: PERSON, direction: 'outbound', providerMessageId: `own-${projectId}`, status: 'delivered' });
    feed = { messaging: [record({ id: `own-${projectId}`, recordType: 'messaging', cost: 0.004, messageId: `own-${projectId}` })] };
    monthTotals = new Map([[num(1), 2.02903]]);

    const result = await runPhoneUsageSweep(new Date('2026-12-05T00:00:00Z'), listRecords, ['today'], [MONTH], listNumberCharges);
    expect(result).toMatchObject({ charged: 0, numberCharges: 0 });
    expect(await phoneDebits()).toEqual([]);
  });

  test('a record is charged once: a second sweep, and a record listed twice, take nothing more', async () => {
    const once = record({ id: `rec-once-${projectId}`, recordType: 'messaging', cost: 0.004, messageId: `msg-${projectId}` });
    feed = { messaging: [once, once] };
    await runPhoneUsageSweep(new Date(), listRecords, ['today'], [], listNumberCharges);
    await runPhoneUsageSweep(new Date(), listRecords, ['today'], [], listNumberCharges);

    expect((await phoneDebits()).length).toBe(1);
    expect(await balance()).toBeCloseTo(10 - 0.004, 8);
    const rows = await db.select().from(phoneUsageCharges).where(eq(phoneUsageCharges.projectId, projectId));
    expect(rows.map((r) => [r.recordId, Number(r.amountUsd)])).toEqual([[`rec-once-${projectId}`, 0.004]]);
  });

  test("a record of a number this environment does not hold, and a free one, charge nothing", async () => {
    feed = {
      messaging: [record({ id: `rec-other-${projectId}`, recordType: 'messaging', cost: 0.004, messageId: 'another-environment-message' })],
      recording: [record({ id: `rec-free-${projectId}`, recordType: 'recording', cost: 0, callLegId: `leg-${projectId}` })],
    };
    const result = await runPhoneUsageSweep(new Date(), listRecords, ['today'], [], listNumberCharges);

    expect(result).toMatchObject({ charged: 0, unmatched: 1 });
    expect(await phoneDebits()).toEqual([]);
    expect(await balance()).toBe(10);
  });
});

withDb("a number's own charges (setup, rent, feature fees) are Telnyx's monthly breakdown, 1:1", () => {
  const sweepMonth = () => runPhoneUsageSweep(new Date('2026-12-05T12:00:00Z'), listRecords, ['today'], [MONTH], listNumberCharges);

  test("the holder pays the month's total as Telnyx lists it, then each fee added later, once", async () => {
    monthTotals = new Map([[NUMBER, 2.02903]]);
    expect((await sweepMonth()).numberCharges).toBe(1);
    expect((await sweepMonth()).numberCharges).toBe(0);
    monthTotals = new Map([[NUMBER, 2.12903]]);
    expect((await sweepMonth()).numberCharges).toBe(1);

    expect((await phoneDebits()).map((d) => [d.key, Math.abs(Number(d.amount)), d.description])).toEqual([
      [`phone:number:${connectionId}:${MONTH}:2.02903`, 2.02903, 'Phone: number rent and fees'],
      [`phone:number:${connectionId}:${MONTH}:2.12903`, 0.1, 'Phone: number rent and fees'],
    ]);
    expect(await balance()).toBeCloseTo(10 - 2.12903, 8);
  });

  test('a number bought mid-month pays only what came after it was bought', async () => {
    const rebought = await numberRow({ phoneNumber: num(2), metadata: { charges_baseline: { month: MONTH, usd: 2.02903 } } });
    monthTotals = new Map([[num(2), 3.90096]]);
    await sweepMonth();

    expect((await phoneDebits()).map((d) => [d.key, Math.abs(Number(d.amount))])).toEqual([[`phone:number:${rebought}:${MONTH}:1.87193`, 1.87193]]);
    expect(await balance()).toBeCloseTo(10 - 1.87193, 8);
  });

  test('a removed number is settled at removal and never charged by the sweep after', async () => {
    breakdown = [{ tn: num(3), services: [{ name: 'numbers', cost_type: 'otc', cost: '-1.00000' }, { name: 'numbers', cost_type: 'partial-mrc', cost: '-0.87097' }] }];
    const removed = await numberRow({ phoneNumber: num(3) });
    await settlePhoneNumberCharges(removed, new Date('2026-12-05T12:00:00Z'));
    await db.update(connectorConnections).set({ status: 'revoked' }).where(eq(connectorConnections.connectionId, removed));
    monthTotals = new Map([[num(3), 5]]);
    await sweepMonth();

    expect((await phoneDebits()).map((d) => [d.key, Math.abs(Number(d.amount))])).toEqual([[`phone:number:${removed}:${MONTH}:1.87097`, 1.87097]]);
  });

  test('a number billed by the earlier 30-day rent is not charged again for its purchase month, and is from the next month', async () => {
    const legacy = await numberRow({ phoneNumber: num(4), createdAt: new Date('2026-12-03T00:00:00Z'), metadata: { rent: { monthly_cost: 1, period: 1, next_at: '2027-01-02T00:00:00.000Z' } } });
    monthTotals = new Map([[num(4), 2.02903]]);
    await sweepMonth();
    expect(await phoneDebits()).toEqual([]);

    monthTotals = new Map([[num(4), 1.1]]);
    await runPhoneUsageSweep(new Date('2027-01-01T12:00:00Z'), listRecords, ['today'], ['2027-01'], listNumberCharges);
    expect((await phoneDebits()).map((d) => d.key)).toEqual([`phone:number:${legacy}:2027-01:1.1`]);
  });
});
