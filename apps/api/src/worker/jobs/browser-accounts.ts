import { sweepBrowserAccounts } from '../../connectors/kortix-agent/browser/sweep';
import { runWorkerTick } from '../../shared/audit-scope';
import { leaderTimer } from '../../shared/leader-timer';

const INTERVAL_MS = 60_000;

// Leader only, serial: every minute, end the Browser accounts' leases that ran
// out (save the agent's browser into its profile, then delete it), stamp the
// open browsers Platinum still runs alive for billing and close the ones it no
// longer runs, and delete the Platinum profile of every removed account
// (connectors/kortix-agent/browser/sweep.ts). A deployment without Browser
// accounts reads three empty queries.
const worker = leaderTimer(async () => {
  await runWorkerTick('browser-accounts', () => sweepBrowserAccounts());
  return INTERVAL_MS;
}, { name: 'browser-accounts' });

export function startBrowserAccountsWorker(): void {
  worker.start();
}

export const stopBrowserAccountsWorker = worker.stop;
