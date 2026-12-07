import { expect, test } from 'bun:test';

import { autoDismissedAfterDays, changeRequestMergeFacts, mergeNote } from './undo-copy';

test('the 7-day rule names its days; a person dismissal and an older server name none', () => {
  expect(autoDismissedAfterDays({ auto_dismissed: { at: '2026-12-01T00:00:00Z', after_days: 7 } })).toBe(7);
  expect(autoDismissedAfterDays({ auto_dismissed: null })).toBeNull();
  expect(autoDismissedAfterDays({})).toBeNull();
});

test('a merged change reads Reverted, then Merged automatically, from the change request fields', () => {
  const t = (key: string) => key;
  expect(mergeNote(changeRequestMergeFacts({ revert: { reverted_at: '2026-12-01T00:00:00Z' }, merge_mode: 'auto' }), t)).toBe('reverted');
  expect(mergeNote(changeRequestMergeFacts({ merge_mode: 'auto' }), t)).toBe('mergedAutomatically');
  expect(mergeNote(changeRequestMergeFacts({ auto_merge: { status: 'merged' } }), t)).toBe('mergedAutomatically');
  expect(mergeNote(changeRequestMergeFacts({}), t)).toBeNull();
  expect(mergeNote({ mergedAutomatically: true }, t)).toBe('mergedAutomatically');
});
