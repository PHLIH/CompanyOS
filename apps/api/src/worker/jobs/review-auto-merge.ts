import { logger } from '../../lib/logger';
import { runReviewAutoMergeTick } from '../../projects/surface';
import { runWorkerTick } from '../../shared/audit-scope';
import { leaderTimer } from '../../shared/leader-timer';

const TICK_MS = 5 * 60_000;

// Leader only (flag `review_automation`, `review_policy.auto_merge = 'low_risk'`):
// merges proposed changes Kortix rates low risk once their grace period passed,
// as the person who set the rule, at most 20 per project in 24 h and 10 per
// tick (projects/review-auto-merge.ts). A person's Stop (auto_merge off) takes
// effect on the next change. Fixed tick; fires once on start.
const worker = leaderTimer(async () => {
  try {
    await runWorkerTick('review-auto-merge', () => runReviewAutoMergeTick());
  } catch (err) {
    logger.error('[review auto-merge] tick failed', { error: String(err) });
  }
  return TICK_MS;
});

export const startReviewAutoMergeWorker = worker.start;
export const stopReviewAutoMergeWorker = worker.stop;
