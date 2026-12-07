/**
 * Review v2, the parts with no JSX: which choice merges, the refusal text for
 * a risk change, the dismissal reasons, and what auto-merge merged today.
 * Pure, so web tests and mobile can share them.
 */

import type { ReviewItem } from './types';

type Change = Extract<ReviewItem, { kind: 'change' }>;

/** A choice label that means "merge this change": the real Merge runs, not a reply. */
export function isMergeChoice(label: string): boolean {
  return /^\s*merge(\s+(it|this|now|this change))?\s*[.!]?\s*$/i.test(label);
}

/**
 * A change rated medium or high asks before it merges: M, a "Merge it"
 * choice and the header's Merge open one confirm. Low risk (and an item that
 * is not a change) merges at once and keeps Undo in its toast.
 */
export function mergeNeedsConfirm(item: ReviewItem): item is Change {
  return item.kind === 'change' && (item.risk === 'medium' || item.risk === 'high');
}

/** The choices a person may pick now: an open change the agent offered them on. */
export function changeChoices(item: ReviewItem): { label: string; recommended: boolean }[] {
  if (item.kind !== 'change' || item.status !== 'needs_you') return [];
  return (item.detail.options ?? []).slice(0, 3);
}

/** A change Review can reply on: an open change with an origin session. */
export function canReplyOn(item: ReviewItem): boolean {
  return (
    item.kind === 'change' &&
    Boolean(item.sessionId) &&
    (item.status === 'needs_you' || item.status === 'changes_requested' || item.status === 'waiting')
  );
}

/** The translation key for a refused risk change (`CR_RISK_OVERRIDE_REFUSED`'s `reason`). */
export function riskRefusalKey(reason: unknown): 'riskRefused.notRated' | 'riskRefused.highReason' | 'riskRefused.notContent' | 'riskRefused.generic' {
  if (reason === 'not_rated') return 'riskRefused.notRated';
  if (reason === 'high_reason') return 'riskRefused.highReason';
  if (reason === 'not_content') return 'riskRefused.notContent';
  return 'riskRefused.generic';
}

/** The four dismissal reasons, in the order the popover shows them. */
export const DISMISS_REASONS = ['agent_could_merge', 'not_my_area', 'duplicate', 'not_wanted'] as const;
export type DismissReason = (typeof DISMISS_REASONS)[number];

/**
 * How many changes auto-merge (the `change_request_automerge` flag) merged in
 * the last 24 hours, from raw Done rows (`acted_at` is the merge time,
 * `detail.merged_automatically` is set when no person merged it).
 */
export function countAutoMergedSince(
  rows: readonly { acted_at: string | null; status: string; detail: Record<string, unknown> }[],
  since: number,
): number {
  let count = 0;
  for (const row of rows) {
    if (row.status !== 'approved') continue;
    if (row.detail.merged_automatically !== true) continue;
    const at = row.acted_at ? Date.parse(row.acted_at) : Number.NaN;
    if (!Number.isNaN(at) && at >= since) count += 1;
  }
  return count;
}

/** A merged change auto-merge merged: the Done list's "See them" filter. */
export function isAutoMerged(item: ReviewItem): boolean {
  return item.kind === 'change' && item.status === 'approved' && item.detail.mergedAutomatically === true;
}
