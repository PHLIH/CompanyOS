/**
 * When the low-risk auto-merge rule will merge a change (review v2 C10), for
 * the "Merging soon" section. Read-only: the job (`review-auto-merge-tick.ts`)
 * decides; this only predicts from the same pure rules.
 *
 * A change has an ETA when the workspace rule is on and the change is
 * eligible now apart from its grace period: open, current head rated low,
 * ready, unblocked, no failure on this head, no person action. A person's
 * reply or a risk override other than `low` also counts as a person action.
 * The ETA is the end of the grace period, or now when it already ended. A head
 * the job has not seen yet starts its grace at the job's next look, so it
 * reads as now + grace.
 */
import { resolveFeatureFlag } from '../feature-flags/registry';
import { validRiskOverride } from './change-request-risk-override';
import { autoMergeEligibility, graceAnchor, type AutoMergeChange } from './review-auto-merge';
import { reviewPolicyOfMetadata, type ReviewPolicy } from './review-policy';

/** The rule of a project's metadata when it is on and has an owner, else null. Pure. */
export function autoMergeRuleOfMetadata(metadata: unknown): ReviewPolicy | null {
  const meta = (metadata ?? {}) as Record<string, unknown>;
  if (!resolveFeatureFlag({ experimental: meta.experimental }, 'review_automation')) return null;
  const policy = reviewPolicyOfMetadata(meta);
  return policy.auto_merge === 'low_risk' && policy.enabled_by ? policy : null;
}

/** ISO time the rule merges this change, or null when it will not. Pure. */
export function autoMergeAtOf(change: AutoMergeChange, rule: ReviewPolicy | null, now: Date): string | null {
  if (!rule) return null;
  const meta = change.metadata ?? {};
  if (Array.isArray(meta.replies) && meta.replies.length > 0) return null;
  const override = validRiskOverride(meta, change.headCommitSha);
  if (override && override.level !== 'low') return null;
  const verdict = autoMergeEligibility(change, rule, now);
  if (!verdict.eligible && verdict.reason !== 'grace') return null;
  const graceMs = rule.auto_merge_grace_minutes * 60_000;
  const anchor = graceAnchor(change, rule);
  const at = anchor ? anchor.getTime() + graceMs : now.getTime() + graceMs;
  return new Date(Math.max(at, now.getTime())).toISOString();
}
