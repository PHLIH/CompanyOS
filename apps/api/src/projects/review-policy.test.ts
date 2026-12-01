import { describe, expect, test } from 'bun:test';
import { DEFAULT_REVIEW_POLICY, parseReviewPolicy, parseReviewPolicyPatch, reviewPolicyWriteSubtree } from './review-policy';

const ACTOR = '00000000-0000-4000-8000-0000000000aa';
const NOW = new Date('2026-12-01T10:00:00Z');

describe('parseReviewPolicy', () => {
  test('a project with no policy reads the defaults: reminders on, dismiss after 7 days, auto-merge off after 60 minutes', () => {
    expect(parseReviewPolicy(undefined)).toEqual({ reminders: true, stale_dismiss_days: 7, auto_merge: 'off', auto_merge_grace_minutes: 60 });
    expect(parseReviewPolicy(null)).toEqual({ ...DEFAULT_REVIEW_POLICY });
    expect(parseReviewPolicy([1, 2])).toEqual({ ...DEFAULT_REVIEW_POLICY });
  });

  test('stored values win; a malformed value reads as its default', () => {
    expect(parseReviewPolicy({ reminders: false, stale_dismiss_days: null, auto_merge_grace_minutes: 15 })).toEqual({
      reminders: false,
      stale_dismiss_days: null,
      auto_merge: 'off',
      auto_merge_grace_minutes: 15,
    });
    expect(parseReviewPolicy({ reminders: 'no', stale_dismiss_days: 0, auto_merge: 'all', auto_merge_grace_minutes: 1.5 })).toEqual({ ...DEFAULT_REVIEW_POLICY });
    expect(parseReviewPolicy({ stale_dismiss_days: 366 }).stale_dismiss_days).toBe(7);
  });

  test('enabled_by and enabled_at show only while auto-merge is on', () => {
    expect(parseReviewPolicy({ auto_merge: 'low_risk', enabled_by: ACTOR, enabled_at: NOW.toISOString() })).toMatchObject({
      auto_merge: 'low_risk',
      enabled_by: ACTOR,
      enabled_at: NOW.toISOString(),
    });
    const off = parseReviewPolicy({ auto_merge: 'off', enabled_by: ACTOR, enabled_at: NOW.toISOString() });
    expect(off.enabled_by).toBeUndefined();
    expect(off.enabled_at).toBeUndefined();
    expect(parseReviewPolicy({ auto_merge: 'low_risk', enabled_by: null }).enabled_by).toBeUndefined();
  });
});

describe('parseReviewPolicyPatch', () => {
  test('accepts each setting in range', () => {
    expect(parseReviewPolicyPatch({ reminders: false })).toEqual({ ok: true, patch: { reminders: false } });
    expect(parseReviewPolicyPatch({ stale_dismiss_days: null, auto_merge: 'low_risk', auto_merge_grace_minutes: 0 })).toEqual({
      ok: true,
      patch: { stale_dismiss_days: null, auto_merge: 'low_risk', auto_merge_grace_minutes: 0 },
    });
    expect(parseReviewPolicyPatch({})).toEqual({ ok: true, patch: {} });
  });

  test('refuses a wrong type, a value out of range, an unknown key, or a non-object', () => {
    expect(parseReviewPolicyPatch({ reminders: 1 }).ok).toBe(false);
    expect(parseReviewPolicyPatch({ stale_dismiss_days: 0 }).ok).toBe(false);
    expect(parseReviewPolicyPatch({ stale_dismiss_days: 2.5 }).ok).toBe(false);
    expect(parseReviewPolicyPatch({ auto_merge: 'all' }).ok).toBe(false);
    expect(parseReviewPolicyPatch({ auto_merge_grace_minutes: -1 }).ok).toBe(false);
    expect(parseReviewPolicyPatch({ enabled_by: ACTOR })).toEqual({ ok: false, error: '`enabled_by` is not a review policy setting.' });
    expect(parseReviewPolicyPatch(null).ok).toBe(false);
    expect(parseReviewPolicyPatch('x').ok).toBe(false);
  });
});

describe('reviewPolicyWriteSubtree', () => {
  test('turning auto-merge on records the person and the time; off clears both', () => {
    expect(reviewPolicyWriteSubtree({ auto_merge: 'low_risk' }, ACTOR, NOW)).toEqual({ auto_merge: 'low_risk', enabled_by: ACTOR, enabled_at: NOW.toISOString() });
    expect(reviewPolicyWriteSubtree({ auto_merge: 'off' }, ACTOR, NOW)).toEqual({ auto_merge: 'off', enabled_by: null, enabled_at: null });
  });

  test('a write that does not name auto-merge leaves who enabled it alone', () => {
    expect(reviewPolicyWriteSubtree({ reminders: false }, ACTOR, NOW)).toEqual({ reminders: false });
  });
});
