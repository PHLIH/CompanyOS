import { runPhoneUsageSweep, utcMonth } from '../../channels/phone/billing';
import type { TelnyxRecordRange } from '../../channels/phone/telnyx-api';
import { joinTextingCampaign } from '../../channels/phone/numbers';
import { config } from '../../config';
import { runWorkerTick } from '../../shared/audit-scope';
import { leaderTimer } from '../../shared/leader-timer';

const INTERVAL_MS = 60_000;
let pass = 0;

/**
 * What a pass reads: today's records every minute; yesterday's too every 15
 * minutes (the hour after midnight UTC, records that land late); the last 7
 * days every hour, so a record Telnyx publishes days late is still charged.
 * Number charges: this month every pass, last month too every hour.
 */
export function phoneSweepScope(n: number, now: Date): { ranges: TelnyxRecordRange[]; months: string[] } {
  const hourly = n % 60 === 0;
  const ranges: TelnyxRecordRange[] = hourly ? ['last_7_days'] : n % 15 === 0 ? ['yesterday', 'today'] : ['today'];
  const lastMonth = utcMonth(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)));
  return { ranges, months: hourly ? [lastMonth, utcMonth(now)] : [utcMonth(now)] };
}

// Leader only, serial: every minute, charge Telnyx's detail records of phone
// usage as they land and each number's monthly charges as Telnyx lists them
// (channels/phone/billing.ts); put numbers on the US texting campaign once
// carriers approved it.
const worker = leaderTimer(async () => {
  const now = new Date();
  const { ranges, months } = phoneSweepScope(pass++, now);
  // Both ticks report on every pass, so neither looks stalled where only one has work.
  await runWorkerTick('phone-usage', () => (config.KORTIX_BILLING_INTERNAL_ENABLED ? runPhoneUsageSweep(now, undefined, ranges, months) : Promise.resolve(null)));
  const campaign = config.TELNYX_MESSAGING_CAMPAIGN_ID;
  await runWorkerTick('phone-texting-campaign', () => (campaign ? joinTextingCampaign(campaign) : Promise.resolve(0)));
  return INTERVAL_MS;
}, { name: 'phone-usage' });

/** Runs where a phone carrier is configured and there is upkeep: usage to charge, or a texting campaign to join. */
export function startPhoneUsageWorker(): void {
  if (!config.TELNYX_API_KEY || !(config.KORTIX_BILLING_INTERNAL_ENABLED || config.TELNYX_MESSAGING_CAMPAIGN_ID)) return;
  worker.start();
}

export const stopPhoneUsageWorker = worker.stop;
