/**
 * The review policy as the HTTP route serves it: the effective policy
 * (`review-policy.ts`), the display name of the person who set the auto-merge
 * rule, and why Kortix turned the rule off by itself, if it did.
 *
 * `review_policy.auto_merge_stopped = { reason, at, owner }` is written by the
 * auto-merge job (`review-auto-merge-tick.ts`) when the rule's owner can no
 * longer merge. A person who turns the rule on again clears it.
 */
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { metadataMergeSubtree, projectsView, updateProjectRowsReturning } from '../workspaces/rows';
import { resolveUserIdentities } from './lib/user-identity';
import { parseReviewPolicy, reviewPolicyWriteSubtree, type ReviewPolicy, type ReviewPolicyPatch } from './review-policy';

export interface AutoMergeStopped {
  /** `owner_cannot_merge`: the person who set the rule lost `project.gitops.merge`. */
  reason: string;
  at: string;
}

/** The wire shape of `GET` / `PATCH …/review-policy` (`{ review_policy }`). */
export interface ReviewPolicyView {
  reminders: boolean;
  stale_dismiss_days: number | null;
  auto_merge: ReviewPolicy['auto_merge'];
  auto_merge_grace_minutes: number;
  enabled_by: string | null;
  enabled_by_name: string | null;
  enabled_at: string | null;
  auto_merge_stopped: AutoMergeStopped | null;
}

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

/** The stop record of a stored `review_policy`, or null. Pure. */
export function autoMergeStoppedOf(stored: unknown): AutoMergeStopped | null {
  const raw = record(record(stored)?.auto_merge_stopped);
  if (!raw || typeof raw.reason !== 'string' || typeof raw.at !== 'string') return null;
  return { reason: raw.reason, at: raw.at };
}

/** The name "rule set by {name}" shows: the profile name, else the part of the email before `@`. Pure. */
export function personDisplayName(identity: { displayName: string | null; email: string | null } | undefined): string | null {
  const name = identity?.displayName?.trim();
  if (name) return name;
  const local = identity?.email?.split('@')[0]?.trim();
  return local || null;
}

/** The display name of one person, or null. Never throws. */
export async function displayNameOf(userId: string): Promise<string | null> {
  try {
    const identities = await resolveUserIdentities([userId]);
    return personDisplayName(identities.get(userId));
  } catch {
    return null;
  }
}

async function viewOf(storedPolicy: unknown): Promise<ReviewPolicyView> {
  const policy = parseReviewPolicy(storedPolicy);
  const enabledBy = policy.enabled_by ?? null;
  return {
    reminders: policy.reminders,
    stale_dismiss_days: policy.stale_dismiss_days,
    auto_merge: policy.auto_merge,
    auto_merge_grace_minutes: policy.auto_merge_grace_minutes,
    enabled_by: enabledBy,
    enabled_by_name: enabledBy ? await displayNameOf(enabledBy) : null,
    enabled_at: policy.enabled_at ?? null,
    auto_merge_stopped: policy.auto_merge === 'off' ? autoMergeStoppedOf(storedPolicy) : null,
  };
}

/** The project's review policy view, or null when the project does not exist. */
export async function readReviewPolicyView(projectId: string): Promise<ReviewPolicyView | null> {
  const [row] = await db
    .select({ metadata: projectsView.metadata })
    .from(projectsView)
    .where(eq(projectsView.projectId, projectId))
    .limit(1);
  if (!row) return null;
  return viewOf((row.metadata as Record<string, unknown> | null)?.review_policy);
}

/**
 * The subtree a person's validated write stores. Turning auto-merge on when it
 * is already on changes nothing about who set it (the rule keeps its owner and
 * its start time); any write that names `auto_merge` clears the stop record. Pure.
 */
export function personPolicyWriteSubtree(
  patch: ReviewPolicyPatch,
  current: Pick<ReviewPolicy, 'auto_merge'>,
  actorUserId: string,
  now: Date,
): Record<string, unknown> {
  const effective: ReviewPolicyPatch = { ...patch };
  if (effective.auto_merge === 'low_risk' && current.auto_merge === 'low_risk') delete effective.auto_merge;
  const subtree = reviewPolicyWriteSubtree(effective, actorUserId, now);
  if (patch.auto_merge !== undefined) subtree.auto_merge_stopped = null;
  return subtree;
}

/**
 * Merge a person's validated patch into the stored policy in one statement and
 * return the new view, or null when the project does not exist.
 */
export async function writeReviewPolicyAsPerson(
  projectId: string,
  patch: ReviewPolicyPatch,
  actorUserId: string,
  now = new Date(),
): Promise<ReviewPolicyView | null> {
  const [current] = await db
    .select({ metadata: projectsView.metadata })
    .from(projectsView)
    .where(eq(projectsView.projectId, projectId))
    .limit(1);
  if (!current) return null;
  const currentPolicy = parseReviewPolicy((current.metadata as Record<string, unknown> | null)?.review_policy);
  const [row] = await updateProjectRowsReturning(eq(projectsView.projectId, projectId), {
    metadata: metadataMergeSubtree('review_policy', personPolicyWriteSubtree(patch, currentPolicy, actorUserId, now)),
  });
  if (!row) return null;
  return viewOf((row.metadata as Record<string, unknown> | null)?.review_policy);
}
