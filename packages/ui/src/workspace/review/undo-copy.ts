/**
 * What a merged change says about how it was merged and whether the merge
 * still stands: "Merge undone", "Merged as part of #8", "Merged
 * automatically · rule set by Sam". One line, the same on the Review row, the
 * Review pane and the change dialog.
 */

/** The `hardcodedUi.reviewUndo` translator, typed loosely. */
type UndoTranslator = (key: string, values?: Record<string, string | number>) => string;

/** The facts the line reads, from a review item or a change request. */
export interface MergeFacts {
  revertedAt?: string | null;
  landedViaCrId?: string | null;
  landedViaNumber?: number | null;
  autoMergedByName?: string | null;
}

/** Undo merge applies only to a change merged on its own. */
export const canUndoMerge = (facts: MergeFacts) => !facts.landedViaCrId && facts.landedViaNumber == null;

/**
 * The line for a merged change, or null for a plain merge. `numberOf` finds
 * the number of the change that carried this one among the loaded changes.
 */
export function mergeNote(
  facts: MergeFacts,
  t: UndoTranslator,
  numberOf?: (crId: string) => number | undefined,
): string | null {
  if (facts.revertedAt) return t('mergeUndone');
  const via =
    facts.landedViaNumber ?? (facts.landedViaCrId ? numberOf?.(facts.landedViaCrId) : undefined) ?? undefined;
  if (via != null) return t('mergedAsPartOf', { number: via });
  if (facts.landedViaCrId) return t('mergedAsPartOfAnother');
  if (facts.autoMergedByName) return t('mergedAutomatically', { name: facts.autoMergedByName });
  return null;
}

/** The same facts, read from a `ChangeRequest` (C2 serializer fields). */
export function changeRequestMergeFacts(cr: {
  reverted_at?: string | null;
  landed_via?: string | null;
  auto_merged?: { enabled_by_name: string | null } | null;
}): MergeFacts {
  return {
    revertedAt: cr.reverted_at ?? null,
    landedViaCrId: cr.landed_via ?? null,
    autoMergedByName: cr.auto_merged?.enabled_by_name ?? null,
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
