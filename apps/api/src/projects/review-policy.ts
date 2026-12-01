/**
 * A project's review policy: what Kortix does on its own with proposed changes
 * (change requests) that wait for review. Stored in
 * `projects.metadata.review_policy`, never in `kortix.yaml`: it is a choice of
 * the people who run the workspace, not of the agents that write to the repo.
 *
 * - `reminders`: tell people about changes that wait (`review_waiting`, the
 *   reminder job `worker/jobs/review-reminders.ts`). Default on.
 * - `stale_dismiss_days`: dismiss an open change after this many days with no
 *   activity (`worker/jobs/review-stale-dismiss.ts`). The work is kept and
 *   Reopen brings it back. `null` turns it off. Default 7.
 * - `auto_merge` / `auto_merge_grace_minutes`: the low-risk auto-merge rule.
 *   Off by default. Only `enabled_by` (the person who turned it on) and
 *   `enabled_at` are recorded with it.
 *
 * Both jobs act only in a project whose `review_automation` flag is on.
 * Nothing in this policy ever merges a change because of its age.
 *
 * Writes are an atomic subtree merge (`metadataMergeSubtree`): two writers of
 * different keys never lose each other's change, and no other metadata key is
 * touched.
 */
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { metadataMergeSubtree, projectsView, updateProjectRowsReturning } from '../workspaces/rows';

export type ReviewAutoMerge = 'off' | 'low_risk';

export interface ReviewPolicy {
  reminders: boolean;
  stale_dismiss_days: number | null;
  auto_merge: ReviewAutoMerge;
  auto_merge_grace_minutes: number;
  /** The person who turned auto-merge on. Absent while it is off. */
  enabled_by?: string;
  /** When auto-merge was turned on (ISO). Absent while it is off. */
  enabled_at?: string;
}

/** The keys a write may set. `enabled_by` / `enabled_at` follow `auto_merge`. */
export type ReviewPolicyPatch = Partial<Pick<ReviewPolicy, 'reminders' | 'stale_dismiss_days' | 'auto_merge' | 'auto_merge_grace_minutes'>>;

export const DEFAULT_REVIEW_POLICY: Readonly<ReviewPolicy> = Object.freeze({
  reminders: true,
  stale_dismiss_days: 7,
  auto_merge: 'off',
  auto_merge_grace_minutes: 60,
});

/** Accepted ranges. Outside them a write is refused, and a stored value reads as the default. */
export const STALE_DISMISS_DAYS_RANGE = { min: 1, max: 365 } as const;
export const AUTO_MERGE_GRACE_MINUTES_RANGE = { min: 0, max: 10_080 } as const;

const isIntIn = (value: unknown, range: { min: number; max: number }): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= range.min && value <= range.max;

/**
 * The effective policy of a stored `review_policy` value: every key the store
 * lacks, or holds in a shape this code does not accept, reads as its default.
 * Pure; never throws.
 */
export function parseReviewPolicy(stored: unknown): ReviewPolicy {
  const raw = stored && typeof stored === 'object' && !Array.isArray(stored) ? (stored as Record<string, unknown>) : {};
  const policy: ReviewPolicy = {
    reminders: typeof raw.reminders === 'boolean' ? raw.reminders : DEFAULT_REVIEW_POLICY.reminders,
    stale_dismiss_days:
      raw.stale_dismiss_days === null
        ? null
        : isIntIn(raw.stale_dismiss_days, STALE_DISMISS_DAYS_RANGE)
          ? raw.stale_dismiss_days
          : DEFAULT_REVIEW_POLICY.stale_dismiss_days,
    auto_merge: raw.auto_merge === 'low_risk' ? 'low_risk' : 'off',
    auto_merge_grace_minutes: isIntIn(raw.auto_merge_grace_minutes, AUTO_MERGE_GRACE_MINUTES_RANGE)
      ? raw.auto_merge_grace_minutes
      : DEFAULT_REVIEW_POLICY.auto_merge_grace_minutes,
  };
  if (policy.auto_merge === 'low_risk') {
    if (typeof raw.enabled_by === 'string' && raw.enabled_by) policy.enabled_by = raw.enabled_by;
    if (typeof raw.enabled_at === 'string' && raw.enabled_at) policy.enabled_at = raw.enabled_at;
  }
  return policy;
}

export type ReviewPolicyPatchResult = { ok: true; patch: ReviewPolicyPatch } | { ok: false; error: string };

/**
 * Validate a write. Unknown keys, a wrong type or a value out of range refuse
 * the whole patch, with one sentence that names the key. Pure.
 */
export function parseReviewPolicyPatch(input: unknown): ReviewPolicyPatchResult {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, error: 'The review policy must be an object.' };
  const raw = input as Record<string, unknown>;
  const patch: ReviewPolicyPatch = {};
  for (const [key, value] of Object.entries(raw)) {
    switch (key) {
      case 'reminders':
        if (typeof value !== 'boolean') return { ok: false, error: '`reminders` must be true or false.' };
        patch.reminders = value;
        break;
      case 'stale_dismiss_days':
        if (value !== null && !isIntIn(value, STALE_DISMISS_DAYS_RANGE)) {
          return { ok: false, error: `\`stale_dismiss_days\` must be null or a whole number from ${STALE_DISMISS_DAYS_RANGE.min} to ${STALE_DISMISS_DAYS_RANGE.max}.` };
        }
        patch.stale_dismiss_days = value as number | null;
        break;
      case 'auto_merge':
        if (value !== 'off' && value !== 'low_risk') return { ok: false, error: '`auto_merge` must be "off" or "low_risk".' };
        patch.auto_merge = value;
        break;
      case 'auto_merge_grace_minutes':
        if (!isIntIn(value, AUTO_MERGE_GRACE_MINUTES_RANGE)) {
          return { ok: false, error: `\`auto_merge_grace_minutes\` must be a whole number from ${AUTO_MERGE_GRACE_MINUTES_RANGE.min} to ${AUTO_MERGE_GRACE_MINUTES_RANGE.max}.` };
        }
        patch.auto_merge_grace_minutes = value;
        break;
      default:
        return { ok: false, error: `\`${key}\` is not a review policy setting.` };
    }
  }
  return { ok: true, patch };
}

/**
 * The stored subtree a validated patch writes. A write that names
 * `auto_merge` records who set it: `low_risk` stores the actor and the time,
 * `off` clears both (JSON null, read as absent). Pure.
 */
export function reviewPolicyWriteSubtree(patch: ReviewPolicyPatch, actorUserId: string, now: Date): Record<string, unknown> {
  const subtree: Record<string, unknown> = { ...patch };
  if (patch.auto_merge === 'low_risk') {
    subtree.enabled_by = actorUserId;
    subtree.enabled_at = now.toISOString();
  } else if (patch.auto_merge === 'off') {
    subtree.enabled_by = null;
    subtree.enabled_at = null;
  }
  return subtree;
}

/** The effective review policy of a project, or null when the project does not exist. */
export async function readReviewPolicy(projectId: string): Promise<ReviewPolicy | null> {
  const [row] = await db
    .select({ metadata: projectsView.metadata })
    .from(projectsView)
    .where(eq(projectsView.projectId, projectId))
    .limit(1);
  if (!row) return null;
  return parseReviewPolicy((row.metadata as Record<string, unknown> | null)?.review_policy);
}

/**
 * Merge `patch` into the project's stored policy in one statement and return
 * the effective policy, or null when the project does not exist. Throws
 * `Error` with the validation sentence on an invalid patch: a route validates
 * with {@link parseReviewPolicyPatch} first and answers 400.
 * `actorUserId` is the person who writes (recorded as `enabled_by`).
 */
export async function writeReviewPolicy(projectId: string, patch: unknown, actorUserId: string, now = new Date()): Promise<ReviewPolicy | null> {
  const parsed = parseReviewPolicyPatch(patch);
  if (!parsed.ok) throw new Error(parsed.error);
  const [row] = await updateProjectRowsReturning(eq(projectsView.projectId, projectId), {
    metadata: metadataMergeSubtree('review_policy', reviewPolicyWriteSubtree(parsed.patch, actorUserId, now)),
  });
  if (!row) return null;
  return parseReviewPolicy((row.metadata as Record<string, unknown> | null)?.review_policy);
}

/** The effective policies of many projects from their metadata, as the jobs read them. Pure. */
export function reviewPolicyOfMetadata(metadata: unknown): ReviewPolicy {
  return parseReviewPolicy((metadata as Record<string, unknown> | null)?.review_policy);
}
