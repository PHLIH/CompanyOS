import { EMAIL_INBOX_MONTHLY_PRICE_USD, EMAIL_MESSAGE_PRICE_USD } from '../../billing/services/tiers';
import { settleAndCheckAutoTopup } from '../../billing/services/wallet-debits';
import { wallet } from '../../billing/wallet';
import { config } from '../../config';
import { logger } from '../../lib/logger';
import { creditGateExemptEnv } from '../../router/services/credit-gate-env';
import { accountKeyOfWorkspace } from '../../workspaces/rows';
import { ensureResendInboxWebhook } from '../resend-email-api';
import { emailInboxRentState, listAllManagedEmailInboxRows, setEmailInboxRentState } from './installs';

/**
 * A Kortix-managed inbox is charged exactly what Resend charges Kortix for it
 * (prices in billing/services/tiers.ts), never more:
 *
 *   - Rent: one month when the inbox is created (period 0), then one at each
 *     30-day anniversary while it exists (`runEmailInboxRentSweep`).
 *   - Each email the inbox receives or sends, once. The source is Resend's own
 *     webhook events, `inbox.email.received` and `inbox.email.sent`: one per
 *     email, whichever path sent it (an agent action, a session reply, a draft,
 *     the Resend dashboard). Mail the sender policy refuses still counts at
 *     Resend, so it is charged too.
 *
 * The wallet key is the email id or the inbox and period, so a webhook retry
 * or a second sweep never charges twice. Usage has happened when it is
 * charged, so a charge settles and may take the wallet below zero; the
 * balance gate is before a new inbox (`emailInboxSpendRefusal`). An inbox on
 * the workspace's own Resend key costs Kortix nothing and is never charged.
 */

const PERIOD_MS = 30 * 24 * 60 * 60 * 1000;

/** Billing is on for Kortix-managed deployments; self-host runs on its own Resend key and charges nothing. */
function billingOn(): boolean {
  return config.KORTIX_BILLING_INTERNAL_ENABLED && !creditGateExemptEnv();
}

/** The price a managed inbox shows before it is created; null where nothing is charged. */
export function managedEmailPrice(): { inbox_monthly_usd: number; email_usd: number } | null {
  return billingOn() ? { inbox_monthly_usd: EMAIL_INBOX_MONTHLY_PRICE_USD, email_usd: EMAIL_MESSAGE_PRICE_USD } : null;
}

async function charge(input: { projectId: string; amount: number; description: string; key: string }): Promise<boolean> {
  if (!billingOn()) return true;
  const accountId = await accountKeyOfWorkspace(input.projectId);
  if (!accountId) return false;
  await settleAndCheckAutoTopup({
    accountId,
    amount: input.amount,
    description: input.description,
    kind: 'usage',
    key: { request: input.key },
  });
  return true;
}

/** Why a new managed inbox is refused (an empty wallet), or null. */
export async function emailInboxSpendRefusal(projectId: string): Promise<string | null> {
  if (!billingOn()) return null;
  const accountId = await accountKeyOfWorkspace(projectId);
  if (!accountId) return 'the workspace has no billing account';
  const balance = await wallet.balance(accountId).catch(() => null);
  if (balance && balance.balance <= 0) return 'The workspace has no credits left. Add credits to create a Kortix inbox.';
  return null;
}

/** Charge one email of a managed inbox, once. A failure is logged: the mail itself is never held up. */
export async function chargeManagedInboxEmail(input: {
  projectId: string;
  inboxId: string;
  emailId: string;
  direction: 'received' | 'sent';
}): Promise<void> {
  try {
    await charge({
      projectId: input.projectId,
      amount: EMAIL_MESSAGE_PRICE_USD,
      description: input.direction === 'received' ? 'Email: received' : 'Email: sent',
      key: `email:message:${input.emailId}`,
    });
  } catch (err) {
    logger.warn('[email] message charge failed', {
      inboxId: input.inboxId,
      emailId: input.emailId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/** Charge one 30-day period of a managed inbox, once (the wallet key is the account and the period). */
export async function chargeEmailInboxRent(input: { projectId: string; connectionId: string; email: string; period: number }): Promise<boolean> {
  return charge({
    projectId: input.projectId,
    amount: EMAIL_INBOX_MONTHLY_PRICE_USD,
    description: `Email inbox ${input.email}, 30 days`,
    key: `email:rent:${input.connectionId}:${input.period}`,
  });
}

/**
 * The first period, charged right after the inbox is created. A failed charge
 * leaves the period due now, so the next sweep charges it.
 */
export async function startEmailInboxRent(input: { projectId: string; connectionId: string; email: string }, now = new Date()): Promise<void> {
  if (!billingOn()) return;
  const charged = await chargeEmailInboxRent({ ...input, period: 0 }).catch((err) => {
    logger.warn('[email] first inbox charge failed', { connectionId: input.connectionId, error: err instanceof Error ? err.message : String(err) });
    return false;
  });
  await setEmailInboxRentState(
    input.connectionId,
    charged ? { period: 1, nextAt: new Date(now.getTime() + PERIOD_MS).toISOString() } : { period: 0, nextAt: now.toISOString() },
  );
}

/**
 * The rent sweep (worker/jobs/email-billing.ts): charges every managed inbox
 * whose period came. An inbox created before billing started gets its first
 * period now.
 */
export async function runEmailInboxRentSweep(now = new Date()): Promise<{ rents: number }> {
  let rents = 0;
  for (const row of await listAllManagedEmailInboxRows()) {
    const rent = emailInboxRentState(row.metadata) ?? { period: 0, nextAt: now.toISOString() };
    if (new Date(rent.nextAt) > now) continue;
    const email = typeof row.metadata.email === 'string' ? row.metadata.email : 'inbox';
    const ok = await chargeEmailInboxRent({ projectId: row.projectId, connectionId: row.connectionId, email, period: rent.period }).catch((err) => {
      // The next sweep charges it: the wallet key makes the retry safe.
      logger.warn('[email] inbox rent charge failed', { connectionId: row.connectionId, error: err instanceof Error ? err.message : String(err) });
      return false;
    });
    if (!ok) continue;
    // Periods missed while the worker was down are charged one per sweep until the inbox is current.
    const next = new Date(new Date(rent.nextAt).getTime() + PERIOD_MS).toISOString();
    await setEmailInboxRentState(row.connectionId, { period: rent.period + 1, nextAt: next });
    rents++;
  }
  return { rents };
}

/**
 * Add `inbox.email.sent` to this environment's managed-team webhook, once per
 * process. Webhooks made before sent mail was charged send only received mail
 * (`ensureResendInboxWebhook` updates one in place, keeping its secret).
 */
let managedWebhookCurrent = false;
export async function ensureManagedEmailWebhookEvents(): Promise<boolean> {
  if (managedWebhookCurrent) return true;
  const base = config.KORTIX_URL?.replace(/\/+$/, '');
  if (!config.RESEND_MANAGED_EMAIL_ENABLED || !config.RESEND_API_KEY || !config.RESEND_MANAGED_DOMAIN || !base) return false;
  await ensureResendInboxWebhook(config.RESEND_API_KEY, `${base}/v1/webhooks/email/resend`);
  managedWebhookCurrent = true;
  return true;
}
