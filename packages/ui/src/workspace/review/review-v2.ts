/**
 * Review v2, the parts with no JSX: which changes merge soon and when, which
 * choice merges, the refusal text for a risk change, what a rule suggestion
 * covers, and how a dismissal reason reads. Pure, so web tests and mobile can
 * share them.
 */

import type { ReviewRuleSuggestion } from '@kortix/sdk';
import type { ReviewItem } from './types';

type Change = Extract<ReviewItem, { kind: 'change' }>;

/** A change the workspace's auto-merge rule will merge on its own: it has an `autoMergeAt`. */
export function isMergingSoon(item: ReviewItem): item is Change {
  return item.kind === 'change' && item.status === 'needs_you' && Boolean(item.detail.autoMergeAt);
}

/**
 * Whole minutes until the first of `items` merges, never below 0. Null when
 * none has a valid time.
 */
export function minutesToNextAutoMerge(items: readonly ReviewItem[], now: number): number | null {
  let next: number | null = null;
  for (const item of items) {
    if (item.kind !== 'change' || !item.detail.autoMergeAt) continue;
    const at = Date.parse(item.detail.autoMergeAt);
    if (Number.isNaN(at)) continue;
    if (next === null || at < next) next = at;
  }
  if (next === null) return null;
  return Math.max(0, Math.ceil((next - now) / 60_000));
}

/** A choice label that means "merge this change": the real Merge runs, not a reply. */
export function isMergeChoice(label: string): boolean {
  return /^\s*merge(\s+(it|this|now|this change))?\s*[.!]?\s*$/i.test(label);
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

/** File kinds as a reader says them: `['xlsx', 'docx']` → "XLSX and DOCX". */
export function formatFileKinds(kinds: readonly string[], locale = 'en'): string {
  const upper = [...new Set(kinds.map((k) => k.replace(/^\./, '').toUpperCase()).filter(Boolean))];
  if (upper.length === 0) return '';
  try {
    return new Intl.ListFormat(locale, { style: 'long', type: 'conjunction' }).format(upper);
  } catch {
    return upper.join(', ');
  }
}

/** A folder as the rule shows it: always one trailing slash. */
export function formatFolder(prefix: string): string {
  const trimmed = prefix.replace(/^\/+/, '').replace(/\/+$/, '');
  return trimmed ? `${trimmed}/` : '/';
}

/**
 * A rule id the API accepts (`^[A-Za-z0-9_-]{1,64}$`), stable for one folder
 * and set of kinds: accepting the same suggestion twice replaces one rule.
 */
export function ruleIdFor(suggestion: Pick<ReviewRuleSuggestion, 'path_prefix' | 'file_kinds'>): string {
  const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  const folder = slug(suggestion.path_prefix) || 'root';
  const kinds = [...suggestion.file_kinds].map(slug).filter(Boolean).sort().join('-');
  return `auto-${folder}${kinds ? `-${kinds}` : ''}`.slice(0, 64).replace(/-+$/, '');
}

/**
 * How many changes the auto-merge rule merged in the last 24 hours, from raw
 * Done rows (`acted_at` is the merge time, `detail.auto_merged_by_name` names
 * the rule's owner).
 */
export function countAutoMergedSince(
  rows: readonly { acted_at: string | null; status: string; detail: Record<string, unknown> }[],
  since: number,
): number {
  let count = 0;
  for (const row of rows) {
    if (row.status !== 'approved') continue;
    if (typeof row.detail.auto_merged_by_name !== 'string' || !row.detail.auto_merged_by_name) continue;
    const at = row.acted_at ? Date.parse(row.acted_at) : Number.NaN;
    if (!Number.isNaN(at) && at >= since) count += 1;
  }
  return count;
}

/** A merged change the auto-merge rule merged: the Done list's "See them" filter. */
export function isAutoMerged(item: ReviewItem): boolean {
  return item.kind === 'change' && item.status === 'approved' && Boolean(item.detail.autoMergedByName);
}
