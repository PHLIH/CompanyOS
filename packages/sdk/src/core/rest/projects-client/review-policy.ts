// Review policy — what Kortix does on its own with proposed changes (change
// requests) that wait for review: reminders, the dismissal of changes that
// waited too long, and the low-risk auto-merge rule. Stored per workspace.
// Everything here acts only while the workspace's `review_automation` feature
// flag is on.

import { backendApi } from '../../http/api-client';
import { unwrap } from './shared';

/** `off`: a person merges every change. `low_risk`: a change Kortix rates low risk merges after the grace period. */
export type ReviewAutoMerge = 'off' | 'low_risk';

export interface ReviewPolicy {
  /** Tell people about changes that wait (`review_waiting` notifications). */
  reminders: boolean;
  /** Dismiss an open change after this many days without activity; null never dismisses. */
  stale_dismiss_days: number | null;
  auto_merge: ReviewAutoMerge;
  /** Minutes a low-risk change waits after it opens, or after its last update, before it merges automatically. */
  auto_merge_grace_minutes: number;
  /** The person who turned auto-merge on; null while it is off. */
  enabled_by: string | null;
  /** That person's display name, for "rule set by {name}"; null when unknown or off. */
  enabled_by_name: string | null;
  /** When auto-merge was turned on (ISO); null while it is off. */
  enabled_at: string | null;
  /**
   * Set when Kortix turned auto-merge off by itself, for example because the
   * person who set the rule can no longer merge. Null otherwise. Absent on older servers.
   */
  auto_merge_stopped?: { reason: string; at: string } | null;
}

/** The settings a person may change. Each key is optional; the server keeps the others. */
export interface ReviewPolicyPatch {
  reminders?: boolean;
  stale_dismiss_days?: number | null;
  auto_merge?: ReviewAutoMerge;
  auto_merge_grace_minutes?: number;
}

/** The workspace's review policy. Needs `project.gitops.read`. */
export async function getReviewPolicy(projectId: string): Promise<ReviewPolicy> {
  const res = unwrap(await backendApi.get<{ review_policy: ReviewPolicy }>(`/workspaces/${projectId}/review-policy`));
  return res.review_policy;
}

/**
 * Change the workspace's review policy. A person only: a browser session or an
 * unscoped personal token, with `project.gitops.merge`. An agent session, a
 * service account, a project-bound token or a third-party OAuth app gets 403. Turning `auto_merge` on records the caller
 * as the person who set the rule. 400 `REVIEW_POLICY_INVALID` names the key it refused.
 */
export async function updateReviewPolicy(projectId: string, patch: ReviewPolicyPatch): Promise<ReviewPolicy> {
  const res = unwrap(
    await backendApi.patch<{ review_policy: ReviewPolicy }>(`/workspaces/${projectId}/review-policy`, patch, { showErrors: false }),
  );
  return res.review_policy;
}

/** Where a personal rule came from: set by the person, learned, or a suggestion they accepted. */
export type PersonalReviewRuleSource = 'you' | 'learned' | 'suggested';

/**
 * One of a person's own review rules: changes to these document kinds in this
 * folder may merge automatically for changes the person started, inside the
 * workspace's auto-merge rule and never above low risk.
 */
export interface PersonalReviewRule {
  id: string;
  kind: 'auto_merge_path';
  path_prefix: string;
  file_kinds: string[];
  enabled: boolean;
  source: PersonalReviewRuleSource;
  created_at: string;
}

export interface PersonalReviewRuleInput {
  /** A folder, e.g. `docs/`. A folder that runs, configures or steers an agent is refused. */
  path_prefix: string;
  /** Document, table and image kinds only, e.g. `['md', 'csv']`. */
  file_kinds: string[];
  /** Default true. */
  enabled?: boolean;
  /** Default `you`. */
  source?: PersonalReviewRuleSource;
}

/** The caller's own review rules, oldest first. A person only. */
export async function getMyReviewRules(projectId: string): Promise<PersonalReviewRule[]> {
  const res = unwrap(await backendApi.get<{ rules: PersonalReviewRule[] }>(`/workspaces/${projectId}/review-policy/me`));
  return res.rules;
}

/** Create or replace the caller's rule `ruleId` (1 to 64 letters, digits, - or _). 400 `REVIEW_RULE_INVALID`; 409 `REVIEW_RULES_LIMIT` at 50 rules. */
export async function putMyReviewRule(projectId: string, ruleId: string, input: PersonalReviewRuleInput): Promise<PersonalReviewRule[]> {
  const res = unwrap(
    await backendApi.put<{ rules: PersonalReviewRule[] }>(
      `/workspaces/${projectId}/review-policy/me/rules/${encodeURIComponent(ruleId)}`,
      input,
      { showErrors: false },
    ),
  );
  return res.rules;
}

/** Remove the caller's rule `ruleId`; 404 `REVIEW_RULE_NOT_FOUND` when it has none by that id. */
export async function deleteMyReviewRule(projectId: string, ruleId: string): Promise<PersonalReviewRule[]> {
  const res = unwrap(
    await backendApi.delete<{ rules: PersonalReviewRule[] }>(
      `/workspaces/${projectId}/review-policy/me/rules/${encodeURIComponent(ruleId)}`,
      { showErrors: false },
    ),
  );
  return res.rules;
}
