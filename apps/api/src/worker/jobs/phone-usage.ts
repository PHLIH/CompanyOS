import { runPhoneUsageSweep } from '../../channels/phone/billing';
import { config } from '../../config';
import { runWorkerTick } from '../../shared/audit-scope';
import { leaderTimer } from '../../shared/leader-timer';

const INTERVAL_MS = 15 * 60_000;

// Leader only, serial: every 15 minutes, charge Telnyx's detail records of
// phone usage and each number's rent every 30 days (channels/phone/billing.ts).
const worker = leaderTimer(async () => {
  await runWorkerTick('phone-usage', () => runPhoneUsageSweep());
  return INTERVAL_MS;
}, { name: 'phone-usage' });

/** Runs only where Kortix charges for usage and a phone carrier is configured. */
export function startPhoneUsageWorker(): void {
  if (!config.KORTIX_BILLING_INTERNAL_ENABLED || !config.TELNYX_API_KEY) return;
  worker.start();
}

export const stopPhoneUsageWorker = worker.stop;
