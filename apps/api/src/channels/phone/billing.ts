import { settleAndCheckAutoTopup } from '../../billing/services/wallet-debits';
import { wallet } from '../../billing/wallet';
import { config } from '../../config';
import { logger } from '../../lib/logger';
import { creditGateExemptEnv } from '../../router/services/credit-gate-env';
import { accountKeyOfWorkspace } from '../../workspaces/rows';
import { type PhoneNumberHolder, phoneNumberHolder } from './numbers';
import { chargedNumberMonth, chargedRecordKeys, connectionOfDetailRecord, recordPhoneUsageCharge } from './store';
import {
  listTelnyxDetailRecords,
  listTelnyxNumberCharges,
  TELNYX_BILLED_RECORD_TYPES,
  type TelnyxDetailRecord,
  type TelnyxRecordRange,
} from './telnyx-api';

/**
 * Phone usage is charged 1:1: the wallet takes exactly what Telnyx billed
 * Kortix, never more. The source is Telnyx's own ledger, its detail records:
 * one record per billed item (a text and its parts and carrier fees; a call
 * leg's control fee, its carrier minutes, its media stream, its speech-to-text,
 * its text-to-speech, its voicemail detection, its recording), each with its
 * exact cost. A webhook's cost is shown on the row but never charged: it
 * leaves out streaming and speech-to-text, and a text's parts.
 *
 * Each record is charged once, to the workspace whose message or call it is
 * (`phone_usage_charges`, keyed by the record's type and id, which are also
 * the wallet's idempotency key). A record no row names (a refused call) goes
 * to the number's holder on our side of it. A record of another environment's
 * number matches nothing here and is left to that environment. A number on a
 * workspace's own Telnyx account is never charged: Telnyx bills that account.
 * Usage has already happened when its record lands, so a charge settles (it
 * may take the wallet below zero); the balance gate is before a send, a call
 * or a purchase (`assertPhoneSpendAllowed`).
 *
 * A number's own charges are not in the detail records: its setup, its rent
 * (prorated in the month it was bought, then taken on the 1st of each month)
 * and its features' fees (SMS) are in Telnyx's monthly charges breakdown. The
 * holder pays each month's total for the number, less what the number had
 * already cost that month before the workspace bought it (`charges_baseline`),
 * as it grows. A removed number settles its month when it is removed.
 */

/** Billing is on for Kortix-managed deployments; self-host runs on its own Telnyx key and charges nothing. */
function billingOn(): boolean {
  return config.KORTIX_BILLING_INTERNAL_ENABLED && !creditGateExemptEnv();
}

async function charge(input: { projectId: string; amount: number; description: string; key: string }): Promise<boolean> {
  if (!billingOn()) return true;
  if (!(input.amount > 0)) return true;
  const accountId = await accountKeyOfWorkspace(input.projectId);
  if (!accountId) return false;
  await settleAndCheckAutoTopup({
    accountId,
    amount: Math.round(input.amount * 1e6) / 1e6,
    description: input.description,
    kind: 'usage',
    key: { request: input.key },
  });
  return true;
}

/** Refuse a send, a call or a purchase when the workspace's wallet is empty. */
export async function assertPhoneSpendAllowed(projectId: string): Promise<string | null> {
  if (!billingOn()) return null;
  const accountId = await accountKeyOfWorkspace(projectId);
  if (!accountId) return 'the workspace has no billing account';
  const balance = await wallet.balance(accountId).catch(() => null);
  if (balance && balance.balance <= 0) return 'the workspace has no credits left: add credits to text or call';
  return null;
}

const RECORD_LABEL: Record<TelnyxDetailRecord['recordType'], string> = {
  messaging: 'text message',
  'call-control': 'call control',
  'sip-trunking': 'call minutes',
  'media-streaming': 'live call audio',
  'speech-to-text': 'call transcription',
  'text-to-speech': 'call speech',
  amd: 'voicemail detection',
  recording: 'call recording',
};

const round6 = (n: number) => Math.round(n * 1e6) / 1e6;

/** The number row a record belongs to: the row its message or call leg is, else the number on our side of it, held when the record happened. */
async function holderOfDetailRecord(record: TelnyxDetailRecord): Promise<PhoneNumberHolder | null> {
  const connectionId = await connectionOfDetailRecord(record);
  if (connectionId) return phoneNumberHolder({ connectionId });
  const ours = record.direction === 'outbound' ? record.from : record.direction === 'inbound' ? record.to : null;
  if (!ours) return null;
  const holder = await phoneNumberHolder({ phoneNumber: ours });
  const heldThen = holder && holder.active && holder.createdAt.getTime() <= new Date(record.occurredAt).getTime();
  return heldThen ? holder : null;
}

/** Charge one detail record to its workspace, once. */
export async function chargeDetailRecord(record: TelnyxDetailRecord): Promise<'charged' | 'unmatched' | 'free' | 'own-account'> {
  if (!(record.cost > 0)) return 'free';
  const holder = await holderOfDetailRecord(record);
  if (!holder) return 'unmatched';
  if (!holder.managed) return 'own-account';
  const charged = await charge({
    projectId: holder.projectId,
    amount: record.cost,
    description: `Phone: ${RECORD_LABEL[record.recordType]}`,
    key: `phone:${record.recordType}:${record.id}`,
  });
  if (!charged) return 'unmatched';
  await recordPhoneUsageCharge({
    recordId: record.id,
    recordType: record.recordType,
    projectId: holder.projectId,
    amountUsd: record.cost,
    occurredAt: new Date(record.occurredAt),
  });
  return 'charged';
}

/** `YYYY-MM` of a date, UTC. */
export const utcMonth = (d: Date) => d.toISOString().slice(0, 7);

/** What the number had already cost in `month` before this row held it: set at purchase. */
function chargesBaseline(holder: PhoneNumberHolder, month: string): number {
  const b = holder.metadata.charges_baseline as { month?: unknown; usd?: unknown } | undefined;
  return b && b.month === month && typeof b.usd === 'number' ? b.usd : 0;
}

/**
 * Charge a number's holder what Telnyx charged for the number in `month` and
 * the holder has not paid yet. Each charge's key carries the running total, so
 * a retry is the same charge and a later fee (the next feature, a second
 * purchase) is a new one.
 */
export async function chargeNumberMonth(holder: PhoneNumberHolder, month: string, telnyxTotal: number): Promise<number> {
  if (!holder.managed) return 0;
  // Bought under the 30-day rent (before 2026-12-05): its purchase month is paid.
  if (holder.metadata.rent && utcMonth(holder.createdAt) === month) return 0;
  const paid = await chargedNumberMonth(holder.connectionId, month);
  const owed = round6(telnyxTotal - chargesBaseline(holder, month) - paid);
  if (!(owed > 0)) return 0;
  const total = round6(paid + owed);
  const ok = await charge({
    projectId: holder.projectId,
    amount: owed,
    description: 'Phone: number rent and fees',
    key: `phone:number:${holder.connectionId}:${month}:${total}`,
  });
  if (!ok) return 0;
  await recordPhoneUsageCharge({
    recordId: `${holder.connectionId}:${month}:${total}`,
    recordType: 'number-month',
    projectId: holder.projectId,
    amountUsd: owed,
    occurredAt: new Date(),
  });
  return owed;
}

/** At removal: the number's charges of this month, before the row stops being charged. */
export async function settlePhoneNumberCharges(connectionId: string, now = new Date()): Promise<void> {
  if (!billingOn()) return;
  const holder = await phoneNumberHolder({ connectionId });
  if (!holder?.managed) return;
  const month = utcMonth(now);
  const total = (await listTelnyxNumberCharges(month)).get(String(holder.metadata.phone_number)) ?? 0;
  await chargeNumberMonth(holder, month, total);
}

/** What `phoneNumber` has cost this month so far, read at purchase: the new holder pays only what comes after. */
export async function phoneNumberChargesSoFar(phoneNumber: string, now = new Date()): Promise<{ month: string; usd: number }> {
  const month = utcMonth(now);
  return { month, usd: (await listTelnyxNumberCharges(month)).get(phoneNumber) ?? 0 };
}

export interface PhoneSweepResult {
  charged: number;
  unmatched: number;
  numberCharges: number;
  failed: string[];
}

/**
 * The phone sweep (worker/jobs/phone-usage.ts): charges every detail record
 * of `ranges` not charged yet, then each number's charges of `months` not
 * paid yet. One record type or month that Telnyx fails to list does not stop
 * the rest; the next pass takes it.
 */
export async function runPhoneUsageSweep(
  now = new Date(),
  listRecords: typeof listTelnyxDetailRecords = listTelnyxDetailRecords,
  ranges: readonly TelnyxRecordRange[] = ['yesterday', 'today'],
  months: readonly string[] = [utcMonth(now)],
  listNumberCharges: typeof listTelnyxNumberCharges = listTelnyxNumberCharges,
): Promise<PhoneSweepResult> {
  const result: PhoneSweepResult = { charged: 0, unmatched: 0, numberCharges: 0, failed: [] };
  for (const type of TELNYX_BILLED_RECORD_TYPES) {
    let records: TelnyxDetailRecord[];
    try {
      records = await listRecords(type, ranges);
    } catch (err) {
      result.failed.push(type);
      logger.warn('[phone] listing usage records failed', { recordType: type, error: err instanceof Error ? err.message : String(err) });
      continue;
    }
    const done = await chargedRecordKeys(records);
    for (const record of records) {
      if (done.has(`${record.recordType}:${record.id}`)) continue;
      try {
        const outcome = await chargeDetailRecord(record);
        if (outcome === 'charged') result.charged++;
        if (outcome === 'unmatched') result.unmatched++;
      } catch (err) {
        // The next sweep charges it: the wallet key makes the retry safe.
        logger.warn('[phone] usage charge failed', { recordId: record.id, recordType: record.recordType, error: err instanceof Error ? err.message : String(err) });
      }
    }
  }
  for (const month of months) {
    let totals: Map<string, number>;
    try {
      totals = await listNumberCharges(month);
    } catch (err) {
      result.failed.push(`number-month:${month}`);
      logger.warn('[phone] listing number charges failed', { month, error: err instanceof Error ? err.message : String(err) });
      continue;
    }
    for (const [phoneNumber, total] of totals) {
      try {
        const holder = await phoneNumberHolder({ phoneNumber });
        // A removed number settled its month at removal; a number of another environment has no row here.
        if (!holder?.active) continue;
        if ((await chargeNumberMonth(holder, month, total)) > 0) result.numberCharges++;
      } catch (err) {
        logger.warn('[phone] number charge failed', { month, error: err instanceof Error ? err.message : String(err) });
      }
    }
  }
  return result;
}
