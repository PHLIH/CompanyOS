/**
 * Integration test (real local DB): self-serve DPA signing (`legal/dpa.ts`).
 * Faked: the Documenso API (an in-memory envelope store with the v2 shapes).
 * Real: kortix.dpa_agreements, its one-open-document index, and audit_events.
 *
 * The contract: an owner or admin gets a signing link for a document made
 * from the DPA template; the state comes back from Documenso, never from a
 * webhook body; only an open document changes; a signed current DPA cannot
 * be started again.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { auditEvents, chatEventDedup, dpaAgreements } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { config } from '../config';
import {
  setDocumensoClientForTests,
  type DocumensoClient,
  type DocumensoEnvelope,
  type UseTemplateInput,
} from '../legal/documenso';
import {
  DPA_EXTERNAL_ID_PREFIX,
  DPA_STARTS_PER_DAY,
  dpaTemplateShape,
  getDpaState,
  handleDocumensoWebhook,
  resetDpaTemplateCacheForTests,
  signedDpaDocument,
  startDpaSigning,
} from '../legal/dpa';
import { db } from '../shared/db';
import { removeSeeded, seedProject, type SeededProject } from './helpers/integration-fixtures';

const TEMPLATE = 'envelope_templatedpa00001';
const OWNER = crypto.randomUUID();
const ADMIN = crypto.randomUUID();
const OWNER_EMAIL = 'dpa-owner@example.test';
const ADMIN_EMAIL = 'dpa-admin@example.test';

function templateEnvelope(): DocumensoEnvelope {
  return {
    id: TEMPLATE,
    type: 'TEMPLATE',
    status: 'DRAFT',
    externalId: null,
    title: 'Kortix DPA',
    completedAt: null,
    recipients: [
      { id: 11, email: 'countersign@kortix.example', name: 'Kortix', token: '', role: 'SIGNER', signingOrder: 2, signingStatus: 'NOT_SIGNED', signedAt: null },
      { id: 10, email: '', name: 'Customer', token: '', role: 'SIGNER', signingOrder: 1, signingStatus: 'NOT_SIGNED', signedAt: null },
    ],
    fields: [
      { id: 100, recipientId: 10, type: 'TEXT', fieldMeta: { label: 'Company legal name' } },
      { id: 101, recipientId: 10, type: 'TEXT', fieldMeta: { label: 'Signer title' } },
      { id: 102, recipientId: 11, type: 'TEXT', fieldMeta: { label: 'Company' } },
      { id: 103, recipientId: 10, type: 'SIGNATURE', fieldMeta: null },
    ],
    envelopeItems: [{ id: 'item_template', order: 1, title: 'dpa.pdf' }],
  };
}

/** An in-memory Documenso team. */
class FakeDocumenso implements DocumensoClient {
  envelopes = new Map<string, DocumensoEnvelope>();
  uses: UseTemplateInput[] = [];
  cancelled: string[] = [];
  deleted: string[] = [];
  getCalls = 0;

  constructor() {
    this.envelopes.set(TEMPLATE, templateEnvelope());
  }

  async getEnvelope(id: string) {
    this.getCalls += 1;
    const e = this.envelopes.get(id);
    return e ? structuredClone(e) : null;
  }

  async useTemplate(input: UseTemplateInput) {
    this.uses.push(structuredClone(input));
    // Envelope ids are unique across the whole Documenso team (and this table).
    const id = `envelope_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const token = `tok-${id}`;
    this.envelopes.set(id, {
      id,
      type: 'DOCUMENT',
      status: 'PENDING',
      externalId: input.externalId,
      title: 'Kortix DPA',
      completedAt: null,
      recipients: [
        { id: 500, email: input.recipient.email, name: input.recipient.name, token, role: 'SIGNER', signingOrder: 1, signingStatus: 'NOT_SIGNED', signedAt: null },
      ],
      fields: [],
      envelopeItems: [{ id: `item_${id}`, order: 1, title: 'dpa.pdf' }],
    });
    return { envelopeId: id, signingUrl: this.signingUrl(token) };
  }

  async cancelEnvelope(id: string) {
    this.cancelled.push(id);
    const e = this.envelopes.get(id);
    if (e) e.status = 'CANCELLED';
  }

  async deleteEnvelope(id: string) {
    this.deleted.push(id);
    this.envelopes.delete(id);
  }

  async downloadSigned(itemId: string) {
    return new Response(`%PDF-1.7 signed ${itemId}`, { headers: { 'Content-Type': 'application/pdf' } });
  }

  signingUrl(token: string) {
    return `https://sign.example.test/sign/${token}`;
  }

  /** The customer signs; with `complete`, the document is done. */
  sign(id: string, complete: boolean) {
    const e = this.envelopes.get(id)!;
    e.recipients[0]!.signingStatus = 'SIGNED';
    e.recipients[0]!.signedAt = '2026-12-02T10:00:00.000Z';
    if (complete) {
      e.status = 'COMPLETED';
      e.completedAt = '2026-12-02T10:00:05.000Z';
    }
  }
}

let fake: FakeDocumenso;
let seeded: SeededProject[] = [];
const saved = { template: config.DOCUMENSO_DPA_TEMPLATE_ID, secret: config.DOCUMENSO_WEBHOOK_SECRET };

async function freshAccount(label: string): Promise<string> {
  const project = await seedProject(label);
  seeded.push(project);
  return project.account_id;
}

function start(accountId: string, overrides: Partial<Parameters<typeof startDpaSigning>[0]> = {}) {
  return startDpaSigning({
    accountId,
    userId: OWNER,
    email: OWNER_EMAIL,
    signerName: 'Synthetic Owner',
    companyName: 'Acme Synthetic Ltd',
    ...overrides,
  });
}

async function rows(accountId: string) {
  return db.select().from(dpaAgreements).where(eq(dpaAgreements.accountId, accountId)).orderBy(dpaAgreements.createdAt);
}

async function auditActions(accountId: string) {
  const events = await db
    .select({ action: auditEvents.action, resourceId: auditEvents.resourceId })
    .from(auditEvents)
    .where(and(eq(auditEvents.accountId, accountId), eq(auditEvents.resourceType, 'dpa_agreement')));
  return events.map((e) => e.action).sort();
}

function webhook(envelopeId: string, externalId: string | null, event = 'DOCUMENT_COMPLETED') {
  // The payload claims COMPLETED; the handler must not believe it.
  return handleDocumensoWebhook({ event, payload: { envelopeId, externalId, status: 'COMPLETED' } });
}

beforeAll(() => {
  config.DOCUMENSO_DPA_TEMPLATE_ID = TEMPLATE;
});

beforeEach(() => {
  fake = new FakeDocumenso();
  setDocumensoClientForTests(fake);
  resetDpaTemplateCacheForTests();
  config.DOCUMENSO_DPA_TEMPLATE_ID = TEMPLATE;
});

afterAll(async () => {
  setDocumensoClientForTests(undefined);
  config.DOCUMENSO_DPA_TEMPLATE_ID = saved.template;
  config.DOCUMENSO_WEBHOOK_SECRET = saved.secret;
  await removeSeeded(seeded);
});

describe('the template', () => {
  test('the customer is the signer named Customer, and only its company field is filled', () => {
    expect(dpaTemplateShape(templateEnvelope())).toEqual({ customerRecipientId: 10, companyFieldIds: [100] });
  });

  test('without a name that says customer, the first signer in signing order is the customer', () => {
    const t = templateEnvelope();
    t.recipients[1]!.name = 'Party A';
    t.recipients[0]!.signingOrder = 0;
    expect(dpaTemplateShape(t)?.customerRecipientId).toBe(11);
  });

  test('a template with no signer has no shape', () => {
    const t = templateEnvelope();
    t.recipients = t.recipients.map((r) => ({ ...r, role: 'CC' }));
    expect(dpaTemplateShape(t)).toBeNull();
  });
});

describe('a deployment without Documenso', () => {
  test('reports the DPA unavailable and refuses a start', async () => {
    const accountId = await freshAccount('dpa-off');
    setDocumensoClientForTests(null);
    expect(await getDpaState(accountId, OWNER)).toEqual({ available: false, signed: null, pending: null });
    expect(await start(accountId)).toMatchObject({ ok: false, code: 'dpa_unavailable' });
    config.DOCUMENSO_DPA_TEMPLATE_ID = '';
    setDocumensoClientForTests(fake);
    expect((await getDpaState(accountId, OWNER)).available).toBe(false);
    expect(fake.uses).toHaveLength(0);
  });
});

describe('starting', () => {
  test('makes one document from the template for the caller and records it', async () => {
    const accountId = await freshAccount('dpa-start');
    const result = await start(accountId);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.signing_url).toMatch(/^https:\/\/sign\.example\.test\/sign\/tok-envelope_[0-9a-f]{16}$/);

    expect(fake.uses).toHaveLength(1);
    const use = fake.uses[0]!;
    expect(use.templateId).toBe(TEMPLATE);
    expect(use.externalId).toBe(`${DPA_EXTERNAL_ID_PREFIX}${result.agreement_id}`);
    expect(use.recipient).toEqual({ id: 10, email: OWNER_EMAIL, name: 'Synthetic Owner' });
    expect(use.prefill).toEqual([{ id: 100, value: 'Acme Synthetic Ltd' }]);
    expect(use.redirectUrl).toContain(`accountId=${accountId}`);
    expect(use.redirectUrl).toContain('accountTab=legal');

    const [row] = await rows(accountId);
    expect(row).toMatchObject({
      agreementId: result.agreement_id,
      status: 'pending',
      templateId: TEMPLATE,
      companyName: 'Acme Synthetic Ltd',
      signerUserId: OWNER,
      signerEmail: OWNER_EMAIL,
    });
    expect(await auditActions(accountId)).toEqual(['legal.dpa.started']);

    const state = await getDpaState(accountId, OWNER);
    expect(state.available).toBe(true);
    expect(state.signed).toBeNull();
    expect(state.pending).toMatchObject({ agreement_id: result.agreement_id, started_by_me: true, current_version: true });
    expect((await getDpaState(accountId, ADMIN)).pending?.started_by_me).toBe(false);
  });

  test('the same caller with the same names gets the open document back', async () => {
    const accountId = await freshAccount('dpa-reuse');
    const first = await start(accountId);
    const again = await start(accountId, { companyName: '  Acme Synthetic Ltd ' });
    expect(again).toEqual(first);
    expect(fake.uses).toHaveLength(1);
    expect(await rows(accountId)).toHaveLength(1);
  });

  test('another name or another member replaces the open document', async () => {
    const accountId = await freshAccount('dpa-replace');
    const first = await start(accountId);
    const renamed = await start(accountId, { companyName: 'Acme Synthetic Limited' });
    const other = await start(accountId, { userId: ADMIN, email: ADMIN_EMAIL, signerName: 'Synthetic Admin' });
    expect(first.ok && renamed.ok && other.ok).toBe(true);
    const all = await rows(accountId);
    expect(all.map((r) => r.status)).toEqual(['cancelled', 'cancelled', 'pending']);
    expect(fake.cancelled).toEqual([all[0]!.envelopeId, all[1]!.envelopeId]);
    expect(all[2]!.signerEmail).toBe(ADMIN_EMAIL);
    expect(await auditActions(accountId)).toEqual([
      'legal.dpa.cancelled',
      'legal.dpa.cancelled',
      'legal.dpa.started',
      'legal.dpa.started',
      'legal.dpa.started',
    ]);
  });

  test('two starts at once make one Documenso document; the other is refused before any call', async () => {
    const accountId = await freshAccount('dpa-race');
    // Documenso answers slowly, so both starts are in flight together.
    const useTemplate = fake.useTemplate.bind(fake);
    fake.useTemplate = async (input) => {
      await Bun.sleep(100);
      return useTemplate(input);
    };
    const results = await Promise.all([
      start(accountId),
      start(accountId, { userId: ADMIN, email: ADMIN_EMAIL, signerName: 'Synthetic Admin' }),
    ]);
    expect(fake.uses).toHaveLength(1);
    expect(fake.deleted).toHaveLength(0);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok)).toEqual([expect.objectContaining({ ok: false, code: 'dpa_in_progress' })]);
    const pending = (await rows(accountId)).filter((r) => r.status === 'pending');
    expect(pending).toHaveLength(1);
  });

  test('a start whose process died blocks the next one for at most a minute', async () => {
    const accountId = await freshAccount('dpa-stale-lease');
    const key = `dpa:start:${accountId}`;
    await db.insert(chatEventDedup).values({ eventId: key, expiresAt: new Date(Date.now() + 30_000) });
    expect(await start(accountId)).toMatchObject({ ok: false, code: 'dpa_in_progress' });
    expect(fake.uses).toHaveLength(0);

    await db.update(chatEventDedup).set({ expiresAt: new Date(Date.now() - 1) }).where(eq(chatEventDedup.eventId, key));
    expect(await start(accountId)).toMatchObject({ ok: true });
    // A finished start leaves no lease behind.
    expect(await db.select().from(chatEventDedup).where(eq(chatEventDedup.eventId, key))).toHaveLength(0);
  });

  test(`stops after ${DPA_STARTS_PER_DAY} starts in 24 hours`, async () => {
    const accountId = await freshAccount('dpa-limit');
    await db.insert(dpaAgreements).values(
      Array.from({ length: DPA_STARTS_PER_DAY }, (_, i) => ({
        accountId,
        envelopeId: `envelope_limit${accountId.slice(0, 8)}${i}`,
        templateId: TEMPLATE,
        status: 'cancelled',
        companyName: 'Acme Synthetic Ltd',
        signerName: 'Synthetic Owner',
        signerEmail: OWNER_EMAIL,
      })),
    );
    expect(await start(accountId)).toMatchObject({ ok: false, code: 'dpa_start_limit' });
    expect(fake.uses).toHaveLength(0);
  });

  test('a Documenso failure answers documenso_error and records nothing', async () => {
    const accountId = await freshAccount('dpa-down');
    fake.useTemplate = async () => {
      const { DocumensoError } = await import('../legal/documenso');
      throw new DocumensoError('Documenso /envelope/use answered 500', 500);
    };
    expect(await start(accountId)).toMatchObject({ ok: false, code: 'documenso_error' });
    expect(await rows(accountId)).toHaveLength(0);
  });
});

describe('finishing', () => {
  test('a webhook reads the document back: pending stays pending, completed becomes signed once', async () => {
    const accountId = await freshAccount('dpa-webhook');
    const result = await start(accountId);
    if (!result.ok) throw new Error('start failed');
    const [row] = await rows(accountId);
    const externalId = `${DPA_EXTERNAL_ID_PREFIX}${result.agreement_id}`;

    // The payload says COMPLETED; Documenso says PENDING. Documenso wins.
    expect(await webhook(row!.envelopeId, externalId)).toEqual({ handled: true });
    expect((await rows(accountId))[0]!.status).toBe('pending');

    fake.sign(row!.envelopeId, true);
    expect(await webhook(row!.envelopeId, externalId)).toEqual({ handled: true });
    const [done] = await rows(accountId);
    expect(done).toMatchObject({ status: 'signed' });
    expect(done!.completedAt?.toISOString()).toBe('2026-12-02T10:00:05.000Z');
    expect(done!.customerSignedAt?.toISOString()).toBe('2026-12-02T10:00:00.000Z');

    // A replay changes nothing and records nothing.
    expect(await webhook(row!.envelopeId, externalId)).toEqual({ handled: true });
    expect(await auditActions(accountId)).toEqual(['legal.dpa.signed', 'legal.dpa.started']);

    const state = await getDpaState(accountId, OWNER);
    expect(state.pending).toBeNull();
    expect(state.signed).toMatchObject({ agreement_id: result.agreement_id, status: 'signed', current_version: true });
    expect(await start(accountId)).toMatchObject({ ok: false, code: 'dpa_already_signed' });
  });

  test('ignores events of other documents', async () => {
    const accountId = await freshAccount('dpa-foreign');
    const result = await start(accountId);
    if (!result.ok) throw new Error('start failed');
    const [row] = await rows(accountId);
    const before = fake.getCalls;
    expect(await webhook(row!.envelopeId, null)).toEqual({ handled: false });
    expect(await webhook(row!.envelopeId, 'sales-contract-17')).toEqual({ handled: false });
    expect(await webhook(row!.envelopeId, `${DPA_EXTERNAL_ID_PREFIX}${crypto.randomUUID()}`)).toEqual({ handled: false });
    expect(await webhook('envelope_unknown000000', `${DPA_EXTERNAL_ID_PREFIX}${result.agreement_id}`)).toEqual({ handled: false });
    expect(await handleDocumensoWebhook('not an object')).toEqual({ handled: false });
    expect(fake.getCalls).toBe(before);
  });

  test('reading the pane catches up without a webhook, including a decline', async () => {
    const accountId = await freshAccount('dpa-decline');
    await start(accountId);
    const [row] = await rows(accountId);
    fake.envelopes.get(row!.envelopeId)!.status = 'REJECTED';
    const state = await getDpaState(accountId, OWNER);
    expect(state.pending).toBeNull();
    expect((await rows(accountId))[0]!.status).toBe('declined');
    expect(await auditActions(accountId)).toEqual(['legal.dpa.declined', 'legal.dpa.started']);
  });

  test('a document deleted in Documenso is cancelled', async () => {
    const accountId = await freshAccount('dpa-deleted');
    await start(accountId);
    const [row] = await rows(accountId);
    fake.envelopes.delete(row!.envelopeId);
    await getDpaState(accountId, OWNER);
    expect((await rows(accountId))[0]!.status).toBe('cancelled');
  });

  test('a customer signature waiting for Kortix is shown and never replaced', async () => {
    const accountId = await freshAccount('dpa-countersign');
    await start(accountId);
    const [row] = await rows(accountId);
    fake.sign(row!.envelopeId, false);
    const state = await getDpaState(accountId, OWNER);
    expect(state.pending?.customer_signed_at).toBe('2026-12-02T10:00:00.000Z');
    expect(await start(accountId, { companyName: 'Other Synthetic Ltd' })).toMatchObject({
      ok: false,
      code: 'dpa_awaiting_countersignature',
    });
    expect(fake.cancelled).toHaveLength(0);
  });

  test('a new DPA version can be signed again; the old one is no longer current', async () => {
    const accountId = await freshAccount('dpa-version');
    await start(accountId);
    const [row] = await rows(accountId);
    fake.sign(row!.envelopeId, true);
    await getDpaState(accountId, OWNER);

    const next = { ...templateEnvelope(), id: 'envelope_templatedpa00002' };
    fake.envelopes.set(next.id, next);
    config.DOCUMENSO_DPA_TEMPLATE_ID = next.id;
    expect((await getDpaState(accountId, OWNER)).signed?.current_version).toBe(false);
    const again = await start(accountId);
    expect(again.ok).toBe(true);
    expect(fake.uses.at(-1)?.templateId).toBe(next.id);
  });
});

describe('the signed PDF', () => {
  test('only a signed DPA of this account downloads', async () => {
    const accountId = await freshAccount('dpa-pdf');
    const otherAccount = await freshAccount('dpa-pdf-other');
    const result = await start(accountId, { companyName: 'Acme/Synthetic "Ltd"' });
    if (!result.ok) throw new Error('start failed');
    expect(await signedDpaDocument(accountId, result.agreement_id)).toBeNull();

    const [row] = await rows(accountId);
    fake.sign(row!.envelopeId, true);
    await getDpaState(accountId, OWNER);

    const doc = await signedDpaDocument(accountId, result.agreement_id);
    expect(doc?.filename).toBe('Kortix DPA - AcmeSynthetic Ltd - 2026-12-02.pdf');
    expect(await new Response(doc!.body).text()).toBe(`%PDF-1.7 signed item_${row!.envelopeId}`);
    expect(await signedDpaDocument(otherAccount, result.agreement_id)).toBeNull();
  });
});
