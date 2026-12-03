/**
 * Self-serve Data Processing Addendum (DPA) signing.
 *
 * Optional: nothing in the product waits for a DPA. A customer whose use
 * needs processor terms (Terms of Service section 8) signs it here instead of
 * asking sales. Workspace settings › Legal shows the state; an owner or admin
 * (`account.write`) signs.
 *
 * 1. `startDpaSigning` makes one Documenso document from the DPA template
 *    (`DOCUMENSO_DPA_TEMPLATE_ID`): the member is the customer signer, the
 *    company's legal name fills the template's company field, Documenso sends
 *    no email, and the member gets the signing link. `externalId` is
 *    `kortix-dpa:<agreement_id>`.
 * 2. The member signs on Documenso and comes back to the Legal pane
 *    (`redirectUrl`).
 * 3. Documenso calls `/v1/webhooks/documenso` (`handleDocumensoWebhook`). The
 *    webhook only names the envelope: the state is read back from the
 *    Documenso API, never taken from the payload. Every read of the pane does
 *    the same for an open document, so a lost webhook only delays the update.
 *
 * Rows: `kortix.dpa_agreements`. One open (`pending`) document per account:
 * a new start replaces it. Only a `pending` row changes; `signed`,
 * `declined` and `cancelled` are final. Audit events:
 * `legal.dpa.started`, `legal.dpa.signed`, `legal.dpa.declined`,
 * `legal.dpa.cancelled`.
 */
import { randomUUID } from 'node:crypto';
import { chatEventDedup, dpaAgreements } from '@kortix/db';
import { SUBPROCESSORS_OPTIONAL, subprocessorEffectiveDate } from '@kortix/shared/subprocessors';
import { and, count, desc, eq, gt, lt } from 'drizzle-orm';
import { config } from '../config';
import { logger } from '../lib/logger';
import { recordAuditEvent } from '../shared/audit';
import { db } from '../shared/db';
import {
  documensoClient,
  DocumensoError,
  sameEmail,
  type DocumensoClient,
  type DocumensoEnvelope,
} from './documenso';

/** `externalId` of every DPA document; the webhook ignores any other. */
export const DPA_EXTERNAL_ID_PREFIX = 'kortix-dpa:';
/** Documents one account may start in 24 hours. Each start is a Documenso document. */
export const DPA_STARTS_PER_DAY = 10;
const DAY_MS = 24 * 60 * 60 * 1000;
const TEMPLATE_CACHE_MS = 5 * 60 * 1000;
export const DPA_TEXT_MAX = 200;

export type DpaStatus = 'pending' | 'signed' | 'declined' | 'cancelled';

export interface DpaAgreementView {
  agreement_id: string;
  status: DpaStatus;
  company_name: string;
  signer_name: string;
  /** The caller started this document (only they can continue it). */
  started_by_me: boolean;
  /** The customer signed; set before `completed_at` when Kortix countersigns. */
  customer_signed_at: string | null;
  completed_at: string | null;
  created_at: string;
  /** Made from the DPA template this deployment offers now. */
  current_version: boolean;
}

export interface DpaState {
  /** This deployment can start a DPA (Documenso key and template set). */
  available: boolean;
  /** The newest signed DPA, or null. */
  signed: DpaAgreementView | null;
  /** The open document, or null. */
  pending: DpaAgreementView | null;
}

export type StartDpaResult =
  | { ok: true; agreement_id: string; signing_url: string }
  | {
      ok: false;
      code:
        | 'dpa_unavailable'
        | 'dpa_already_signed'
        | 'dpa_awaiting_countersignature'
        | 'dpa_start_limit'
        | 'dpa_in_progress'
        | 'documenso_error';
      message: string;
    };

type Row = typeof dpaAgreements.$inferSelect;

function templateId(): string {
  return config.DOCUMENSO_DPA_TEMPLATE_ID.trim();
}

/**
 * True while prod may not send Documenso customer data: before its
 * subprocessor row takes effect (DPA section 7.3, the compliance skill), or
 * when the row is missing. Dev, staging and previews hold synthetic data.
 */
export function documensoOnHold(now: number, env: string): boolean {
  if (env !== 'prod') return false;
  const row = SUBPROCESSORS_OPTIONAL.find((r) => r.name.startsWith('Documenso'));
  if (!row) return true;
  const effective = subprocessorEffectiveDate(row);
  return effective !== null && new Date(now).toISOString().slice(0, 10) < effective;
}

function configuredClient(): DocumensoClient | null {
  if (!templateId() || documensoOnHold(Date.now(), config.INTERNAL_KORTIX_ENV)) return null;
  return documensoClient();
}

/** Workspace settings › Legal, where Documenso sends the signer back. */
export function legalPaneUrl(accountId: string): string {
  const base = (config.FRONTEND_URL || 'http://localhost:3000').replace(/\/+$/, '');
  return `${base}/workspaces?accountId=${encodeURIComponent(accountId)}&accountTab=legal`;
}

function view(row: Row, userId: string | null): DpaAgreementView {
  return {
    agreement_id: row.agreementId,
    status: row.status as DpaStatus,
    company_name: row.companyName,
    signer_name: row.signerName,
    started_by_me: !!userId && row.signerUserId === userId,
    customer_signed_at: row.customerSignedAt?.toISOString() ?? null,
    completed_at: row.completedAt?.toISOString() ?? null,
    created_at: row.createdAt.toISOString(),
    current_version: row.templateId === templateId(),
  };
}

// ─── The template ───────────────────────────────────────────────────────────

export interface DpaTemplateShape {
  /** The template recipient the customer becomes. */
  customerRecipientId: number;
  /** Text fields of the customer that take the company's legal name. */
  companyFieldIds: number[];
}

const COMPANY_FIELD = /company|organi[sz]ation|legal name|customer name|entity/i;
const NOT_COMPANY_FIELD = /title|position|role|signer/i;

/**
 * Which template recipient is the customer, and which fields take the company
 * name. The customer is the signer whose name or email says customer or
 * client; failing that, the first signer in signing order. A company field is
 * a text field of that recipient whose label or placeholder names a company.
 */
export function dpaTemplateShape(template: DocumensoEnvelope): DpaTemplateShape | null {
  const signers = template.recipients
    .filter((r) => r.role === 'SIGNER')
    .sort((a, b) => (a.signingOrder ?? Number.MAX_SAFE_INTEGER) - (b.signingOrder ?? Number.MAX_SAFE_INTEGER) || a.id - b.id);
  const customer = signers.find((r) => /customer|client/i.test(`${r.name} ${r.email}`)) ?? signers[0];
  if (!customer) return null;
  const companyFieldIds = template.fields
    .filter((f) => f.recipientId === customer.id && f.type === 'TEXT')
    .filter((f) => {
      const text = `${f.fieldMeta?.label ?? ''} ${f.fieldMeta?.placeholder ?? ''}`;
      return COMPANY_FIELD.test(text) && !NOT_COMPANY_FIELD.test(text);
    })
    .map((f) => f.id);
  return { customerRecipientId: customer.id, companyFieldIds };
}

// replica-local: one cached template per process; a stale copy lives 5 minutes.
let templateCache: { id: string; at: number; shape: DpaTemplateShape } | null = null;

async function templateShape(client: DocumensoClient, id: string, now: number): Promise<DpaTemplateShape> {
  if (templateCache && templateCache.id === id && now - templateCache.at < TEMPLATE_CACHE_MS) {
    return templateCache.shape;
  }
  const template = await client.getEnvelope(id);
  const shape = template ? dpaTemplateShape(template) : null;
  if (!shape) throw new DocumensoError(`DPA template ${id} has no signer`, null);
  templateCache = { id, at: now, shape };
  return shape;
}

/** Tests start from an empty template cache. */
export function resetDpaTemplateCacheForTests(): void {
  templateCache = null;
}

// ─── Reading and reconciling ────────────────────────────────────────────────

async function pendingRow(accountId: string): Promise<Row | null> {
  const [row] = await db
    .select()
    .from(dpaAgreements)
    .where(and(eq(dpaAgreements.accountId, accountId), eq(dpaAgreements.status, 'pending')))
    .limit(1);
  return row ?? null;
}

async function latestSignedRow(accountId: string): Promise<Row | null> {
  const [row] = await db
    .select()
    .from(dpaAgreements)
    .where(and(eq(dpaAgreements.accountId, accountId), eq(dpaAgreements.status, 'signed')))
    .orderBy(desc(dpaAgreements.completedAt))
    .limit(1);
  return row ?? null;
}

function nextStatus(envelope: DocumensoEnvelope | null): DpaStatus {
  if (!envelope) return 'cancelled';
  switch (envelope.status) {
    case 'COMPLETED':
      return 'signed';
    case 'REJECTED':
      return 'declined';
    case 'CANCELLED':
      return 'cancelled';
    default:
      return 'pending';
  }
}

/**
 * Write the Documenso state of one document onto its row. Only a `pending`
 * row changes, so a replayed webhook or a second reader is a no-op. A row that
 * leaves `pending` gets one audit event.
 */
export async function applyEnvelopeState(row: Row, envelope: DocumensoEnvelope | null): Promise<Row> {
  if (row.status !== 'pending') return row;
  const status = nextStatus(envelope);
  const customer = envelope?.recipients.find((r) => sameEmail(r.email, row.signerEmail));
  const customerSignedAt =
    customer?.signingStatus === 'SIGNED' && customer.signedAt ? new Date(customer.signedAt) : row.customerSignedAt;
  const completedAt =
    status === 'signed' ? new Date(envelope?.completedAt ?? Date.now()) : null;
  if (status === 'pending' && (customerSignedAt?.getTime() ?? null) === (row.customerSignedAt?.getTime() ?? null)) {
    return row;
  }
  const [updated] = await db
    .update(dpaAgreements)
    .set({ status, customerSignedAt, completedAt, updatedAt: new Date() })
    .where(and(eq(dpaAgreements.agreementId, row.agreementId), eq(dpaAgreements.status, 'pending')))
    .returning();
  if (!updated) {
    // Another reader moved it first; return what it wrote.
    const [current] = await db.select().from(dpaAgreements).where(eq(dpaAgreements.agreementId, row.agreementId));
    return current ?? row;
  }
  if (status !== 'pending') {
    await recordAuditEvent({
      accountId: row.accountId,
      actorType: 'system',
      action: `legal.dpa.${status}`,
      resourceType: 'dpa_agreement',
      resourceId: row.agreementId,
      outputSummary: {
        template_id: row.templateId,
        envelope_id: row.envelopeId,
        completed_at: completedAt?.toISOString() ?? null,
      },
    }).catch((err) => logger.warn('[dpa] audit failed', { error: (err as Error).message }));
  }
  return updated;
}

async function reconcile(client: DocumensoClient | null, row: Row | null): Promise<Row | null> {
  if (!row || !client) return row;
  try {
    return await applyEnvelopeState(row, await client.getEnvelope(row.envelopeId));
  } catch (err) {
    // The pane still answers; the next read or the webhook catches up.
    logger.warn('[dpa] reconcile failed', { agreementId: row.agreementId, error: (err as Error).message });
    return row;
  }
}

/** The pane's state. An open document is first read back from Documenso. */
export async function getDpaState(accountId: string, userId: string | null): Promise<DpaState> {
  const client = configuredClient();
  const pending = await reconcile(client, await pendingRow(accountId));
  const signed = await latestSignedRow(accountId);
  return {
    available: !!client,
    signed: signed ? view(signed, userId) : null,
    pending: pending && pending.status === 'pending' ? view(pending, userId) : null,
  };
}

// ─── Starting ───────────────────────────────────────────────────────────────

export interface StartDpaInput {
  accountId: string;
  userId: string;
  email: string;
  signerName: string;
  companyName: string;
  now?: number;
}

function sameText(a: string, b: string): boolean {
  return a.trim() === b.trim();
}

async function cancelPending(client: DocumensoClient, row: Row, reason: string): Promise<void> {
  const [cancelled] = await db
    .update(dpaAgreements)
    .set({ status: 'cancelled', updatedAt: new Date() })
    .where(and(eq(dpaAgreements.agreementId, row.agreementId), eq(dpaAgreements.status, 'pending')))
    .returning({ agreementId: dpaAgreements.agreementId });
  if (!cancelled) return;
  await recordAuditEvent({
    accountId: row.accountId,
    actorType: 'system',
    action: 'legal.dpa.cancelled',
    resourceType: 'dpa_agreement',
    resourceId: row.agreementId,
    outputSummary: { template_id: row.templateId, envelope_id: row.envelopeId, reason },
  }).catch((err) => logger.warn('[dpa] audit failed', { error: (err as Error).message }));
  await client.cancelEnvelope(row.envelopeId, reason).catch((err) =>
    logger.warn('[dpa] Documenso cancel failed', { agreementId: row.agreementId, error: (err as Error).message }),
  );
}

/**
 * Hand the member a signing link. The open document is reused when the same
 * member asks again with the same names; otherwise it is cancelled and a new
 * one is made.
 *
 * One start per account runs at a time: the start holds a lease row in
 * `kortix.chat_event_dedup`. A second concurrent start is refused before any
 * Documenso call, so the daily cap counts every document made. The lease
 * holds no database connection, and a start whose process died blocks the
 * next one for at most `DPA_START_LEASE_MS`.
 */
export async function startDpaSigning(input: StartDpaInput): Promise<StartDpaResult> {
  const client = configuredClient();
  if (!client) {
    return { ok: false, code: 'dpa_unavailable', message: 'This deployment does not offer DPA signing.' };
  }
  const lease = await takeStartLease(input.accountId);
  if (!lease) return IN_PROGRESS;
  try {
    return await startLocked(client, input);
  } finally {
    await db
      .delete(chatEventDedup)
      .where(and(eq(chatEventDedup.eventId, lease.key), eq(chatEventDedup.expiresAt, lease.expiresAt)))
      .catch((err) => logger.warn('[dpa] lease release failed', { error: (err as Error).message }));
  }
}

/** Longer than a start's three Documenso calls at their 10 s timeout. */
export const DPA_START_LEASE_MS = 60_000;

/** The account's start lease, new or taken over from an expired one; null while another start holds it. */
async function takeStartLease(accountId: string): Promise<{ key: string; expiresAt: Date } | null> {
  const key = `dpa:start:${accountId}`;
  const now = new Date();
  const expiresAt = new Date(now.getTime() + DPA_START_LEASE_MS);
  const taken = await db
    .insert(chatEventDedup)
    .values({ eventId: key, expiresAt })
    .onConflictDoUpdate({ target: chatEventDedup.eventId, set: { expiresAt }, setWhere: lt(chatEventDedup.expiresAt, now) })
    .returning({ eventId: chatEventDedup.eventId });
  return taken.length > 0 ? { key, expiresAt } : null;
}

const IN_PROGRESS: StartDpaResult = {
  ok: false,
  code: 'dpa_in_progress',
  message: 'Another DPA request just started. Reload and try again.',
};

async function startLocked(client: DocumensoClient, input: StartDpaInput): Promise<StartDpaResult> {
  const template = templateId();
  const now = input.now ?? Date.now();
  try {
    const pending = await reconcile(client, await pendingRow(input.accountId));
    const signed = await latestSignedRow(input.accountId);
    if (signed && signed.templateId === template) {
      return { ok: false, code: 'dpa_already_signed', message: 'This workspace already signed the current DPA.' };
    }

    if (pending && pending.status === 'pending' && pending.customerSignedAt) {
      // The customer signed; only Kortix's signature is missing. Never replace it.
      return {
        ok: false,
        code: 'dpa_awaiting_countersignature',
        message: 'This workspace signed the DPA. Kortix countersigns it next.',
      };
    }

    if (pending && pending.status === 'pending') {
      const reusable =
        pending.signerUserId === input.userId &&
        pending.templateId === template &&
        sameText(pending.companyName, input.companyName) &&
        sameText(pending.signerName, input.signerName);
      if (reusable) {
        const envelope = await client.getEnvelope(pending.envelopeId);
        const recipient = envelope?.recipients.find((r) => sameEmail(r.email, pending.signerEmail));
        if (envelope?.status === 'PENDING' && recipient?.token) {
          return { ok: true, agreement_id: pending.agreementId, signing_url: client.signingUrl(recipient.token) };
        }
      }
      await cancelPending(client, pending, 'Replaced by a new DPA signing request');
    }

    const [{ started }] = await db
      .select({ started: count() })
      .from(dpaAgreements)
      .where(and(eq(dpaAgreements.accountId, input.accountId), gt(dpaAgreements.createdAt, new Date(now - DAY_MS))));
    if (started >= DPA_STARTS_PER_DAY) {
      return {
        ok: false,
        code: 'dpa_start_limit',
        message: `A workspace can start ${DPA_STARTS_PER_DAY} DPA documents in 24 hours. Try again tomorrow.`,
      };
    }

    const shape = await templateShape(client, template, now);
    const agreementId = randomUUID();
    const created = await client.useTemplate({
      templateId: template,
      externalId: `${DPA_EXTERNAL_ID_PREFIX}${agreementId}`,
      recipient: { id: shape.customerRecipientId, email: input.email, name: input.signerName.trim() },
      prefill: shape.companyFieldIds.map((id) => ({ id, value: input.companyName.trim() })),
      redirectUrl: legalPaneUrl(input.accountId),
    });

    try {
      await db.insert(dpaAgreements).values({
        agreementId,
        accountId: input.accountId,
        envelopeId: created.envelopeId,
        templateId: template,
        companyName: input.companyName.trim(),
        signerUserId: input.userId,
        signerName: input.signerName.trim(),
        signerEmail: input.email,
      });
    } catch (err) {
      // Another start won the one-open-document slot; drop this document.
      await client.deleteEnvelope(created.envelopeId).catch(() => undefined);
      if (isOnePendingViolation(err)) return IN_PROGRESS;
      throw err;
    }

    await recordAuditEvent({
      accountId: input.accountId,
      actorType: 'human',
      actorUserId: input.userId,
      action: 'legal.dpa.started',
      resourceType: 'dpa_agreement',
      resourceId: agreementId,
      outputSummary: { template_id: template, envelope_id: created.envelopeId },
    }).catch((err) => logger.warn('[dpa] audit failed', { error: (err as Error).message }));

    return { ok: true, agreement_id: agreementId, signing_url: created.signingUrl };
  } catch (err) {
    if (err instanceof DocumensoError) {
      logger.warn('[dpa] Documenso call failed', { accountId: input.accountId, status: err.status, error: err.message });
      return { ok: false, code: 'documenso_error', message: 'The signing service did not answer. Try again in a minute.' };
    }
    throw err;
  }
}

/** The insert lost the one-open-document slot (`dpa_agreements_one_pending_key`). */
function isOnePendingViolation(err: unknown): boolean {
  for (const e of [err, (err as { cause?: unknown })?.cause] as Array<
    { code?: string; constraint_name?: string; message?: string } | undefined
  >) {
    if (e?.code !== '23505') continue;
    if (e.constraint_name === 'dpa_agreements_one_pending_key') return true;
    if (e.message?.includes('dpa_agreements_one_pending_key')) return true;
  }
  return false;
}

// ─── Webhook ────────────────────────────────────────────────────────────────

/**
 * A Documenso webhook names an envelope. A DPA document of this deployment
 * (`externalId` = `kortix-dpa:<agreement_id>` and a row with that envelope) is
 * read back from the Documenso API and its row updated. Every other event is
 * ignored: the Kortix Documenso team also signs sales contracts, and dev,
 * staging and prod each receive every event of the team.
 */
export async function handleDocumensoWebhook(body: unknown): Promise<{ handled: boolean }> {
  const payload = (body as { payload?: { envelopeId?: unknown; externalId?: unknown } } | null)?.payload;
  const envelopeId = typeof payload?.envelopeId === 'string' ? payload.envelopeId : '';
  const externalId = typeof payload?.externalId === 'string' ? payload.externalId : '';
  if (!envelopeId || !externalId.startsWith(DPA_EXTERNAL_ID_PREFIX)) return { handled: false };
  const agreementId = externalId.slice(DPA_EXTERNAL_ID_PREFIX.length);
  const [row] = await db.select().from(dpaAgreements).where(eq(dpaAgreements.envelopeId, envelopeId)).limit(1);
  if (!row || row.agreementId !== agreementId) return { handled: false };
  if (row.status !== 'pending') return { handled: true };
  const client = documensoClient();
  if (!client) return { handled: false };
  await applyEnvelopeState(row, await client.getEnvelope(envelopeId));
  return { handled: true };
}

// ─── The signed PDF ─────────────────────────────────────────────────────────

export interface SignedDpaDocument {
  filename: string;
  body: ReadableStream<Uint8Array> | null;
}

/** The executed PDF of one signed DPA of the account, or null. */
export async function signedDpaDocument(accountId: string, agreementId: string): Promise<SignedDpaDocument | null> {
  const [row] = await db
    .select()
    .from(dpaAgreements)
    .where(and(eq(dpaAgreements.agreementId, agreementId), eq(dpaAgreements.accountId, accountId)))
    .limit(1);
  if (!row || row.status !== 'signed') return null;
  const client = documensoClient();
  if (!client) return null;
  const envelope = await client.getEnvelope(row.envelopeId);
  const item = [...(envelope?.envelopeItems ?? [])].sort((a, b) => a.order - b.order)[0];
  if (!item) return null;
  const response = await client.downloadSigned(item.id);
  const day = (row.completedAt ?? row.updatedAt).toISOString().slice(0, 10);
  const company = row.companyName.replace(/[^A-Za-z0-9 ._-]+/g, '').trim().slice(0, 80) || 'Customer';
  return { filename: `Kortix DPA - ${company} - ${day}.pdf`, body: response.body };
}
