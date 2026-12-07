/**
 * What a merged change says about how it was merged and whether the merge
 * still stands: "Reverted" or "Merged automatically". One line, the same on the
 * Review row and the change's cards. The words are `sessionUi.changeRequest`'s
 * (`reverted`, `mergedAutomatically`), the ones the change request dialog uses.
 */

/** The `sessionUi.changeRequest` translator, typed loosely. */
type ChangeTranslator = (key: string, values?: Record<string, string | number>) => string;

/** The facts the line reads, from a review item or a change request. */
export interface MergeFacts {
  revertedAt?: string | null;
  mergedAutomatically?: boolean | null;
}

/** The line for a merged change, or null for a plain merge. */
export function mergeNote(facts: MergeFacts, t: ChangeTranslator): string | null {
  if (facts.revertedAt) return t('reverted');
  if (facts.mergedAutomatically) return t('mergedAutomatically');
  return null;
}

/** The same facts, read from a `ChangeRequest` (`revert`, `merge_mode`, `auto_merge`). */
export function changeRequestMergeFacts(cr: {
  revert?: { reverted_at: string } | null;
  merge_mode?: 'manual' | 'auto';
  auto_merge?: { status: string } | null;
}): MergeFacts {
  return {
    revertedAt: cr.revert?.reverted_at ?? null,
    mergedAutomatically: cr.merge_mode === 'auto' || cr.auto_merge?.status === 'merged',
  };
}

/**
 * Days after which the 7-day rule dismissed this change, or null when a person
 * dismissed it. `auto_dismissed` is optional: older servers do not send it.
 */
export function autoDismissedAfterDays(cr: { auto_dismissed?: { at?: string; after_days?: number } | null }): number | null {
  const days = cr.auto_dismissed?.after_days;
  return typeof days === 'number' && days > 0 ? days : null;
}
