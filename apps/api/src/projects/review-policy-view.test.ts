import { describe, expect, test } from 'bun:test';
import { REVIEW_POLICY_INVALID, isPersonCaller, reviewPolicyBodyResult } from './routes/review-policy';
import { autoMergeStoppedOf, personDisplayName, personPolicyWriteSubtree } from './review-policy-view';

const PERSON = '00000000-0000-4000-8000-0000000000aa';
const NOW = new Date('2026-12-01T10:00:00.000Z');

describe('PATCH /review-policy body', () => {
  test('a valid body passes through as the patch', () => {
    expect(reviewPolicyBodyResult({ auto_merge: 'low_risk' })).toEqual({ ok: true, patch: { auto_merge: 'low_risk' } });
    expect(reviewPolicyBodyResult({ auto_merge_grace_minutes: 30, reminders: false })).toEqual({
      ok: true,
      patch: { auto_merge_grace_minutes: 30, reminders: false },
    });
  });

  test('a wrong value, an unknown key or an empty body is 400 REVIEW_POLICY_INVALID with a sentence that names the key', () => {
    const cases: [unknown, string][] = [
      [{ auto_merge: 'always' }, '`auto_merge`'],
      [{ auto_merge_grace_minutes: -1 }, '`auto_merge_grace_minutes`'],
      [{ auto_merge_grace_minutes: 1.5 }, '`auto_merge_grace_minutes`'],
      [{ stale_dismiss_days: 0 }, '`stale_dismiss_days`'],
      [{ enabled_by: PERSON }, '`enabled_by`'],
      [{}, 'at least one'],
      [[], 'must be an object'],
    ];
    for (const [body, words] of cases) {
      const result = reviewPolicyBodyResult(body);
      expect(result.ok).toBe(false);
      if (result.ok) continue;
      expect(result.status).toBe(400);
      expect(result.body.code).toBe(REVIEW_POLICY_INVALID);
      expect(result.body.error).toContain(words);
    }
  });
});

describe('person-only write', () => {
  const actor = (credential: unknown) => ({ userId: PERSON, accountId: PERSON, credential, ctx: {} }) as never;

  test('a browser session and an unscoped personal token pass', () => {
    expect(isPersonCaller(false, 'supabase', actor({ kind: 'jwt' }))).toBe(true);
    expect(isPersonCaller(false, 'pat', actor({ kind: 'pat', tokenId: 't1', projectId: null }))).toBe(true);
  });

  test('an agent session, a service account, a project session token, a project-bound PAT and a third-party OAuth token are refused', () => {
    expect(isPersonCaller(false, 'pat', actor({ kind: 'agent_session' }))).toBe(false);
    expect(isPersonCaller(false, 'service_account', actor({ kind: 'service_account' }))).toBe(false);
    expect(isPersonCaller(true, 'supabase', actor({ kind: 'jwt' }))).toBe(false);
    expect(isPersonCaller(false, 'pat', actor({ kind: 'pat', tokenId: 't1', projectId: 'p1' }))).toBe(false);
    // A `kortix_oat_` OAuth token resolves to a jwt-kind actor with another authType.
    expect(isPersonCaller(false, 'oauth', actor({ kind: 'jwt' }))).toBe(false);
    expect(isPersonCaller(false, undefined, actor({ kind: 'jwt' }))).toBe(false);
  });
});

describe('personPolicyWriteSubtree', () => {
  test('turning the rule on records the person and the time, and clears a stop', () => {
    expect(personPolicyWriteSubtree({ auto_merge: 'low_risk' }, { auto_merge: 'off' }, PERSON, NOW)).toEqual({
      auto_merge: 'low_risk',
      enabled_by: PERSON,
      enabled_at: NOW.toISOString(),
      auto_merge_stopped: null,
    });
  });

  test('turning it on while it is on keeps its owner and start time', () => {
    expect(personPolicyWriteSubtree({ auto_merge: 'low_risk', auto_merge_grace_minutes: 30 }, { auto_merge: 'low_risk' }, PERSON, NOW)).toEqual({
      auto_merge_grace_minutes: 30,
      auto_merge_stopped: null,
    });
  });

  test('turning it off clears the owner; a write without auto_merge leaves owner and stop alone', () => {
    expect(personPolicyWriteSubtree({ auto_merge: 'off' }, { auto_merge: 'low_risk' }, PERSON, NOW)).toEqual({
      auto_merge: 'off',
      enabled_by: null,
      enabled_at: null,
      auto_merge_stopped: null,
    });
    expect(personPolicyWriteSubtree({ reminders: false }, { auto_merge: 'low_risk' }, PERSON, NOW)).toEqual({ reminders: false });
  });
});

describe('view helpers', () => {
  test('the stop record reads only a complete shape', () => {
    expect(autoMergeStoppedOf({ auto_merge_stopped: { reason: 'owner_cannot_merge', at: NOW.toISOString(), owner: PERSON } })).toEqual({
      reason: 'owner_cannot_merge',
      at: NOW.toISOString(),
    });
    expect(autoMergeStoppedOf({ auto_merge_stopped: null })).toBeNull();
    expect(autoMergeStoppedOf(undefined)).toBeNull();
  });

  test('"rule set by {name}" uses the profile name, else the email before @', () => {
    expect(personDisplayName({ displayName: 'Ada Lovelace', email: 'ada@example.com' })).toBe('Ada Lovelace');
    expect(personDisplayName({ displayName: null, email: 'ada@example.com' })).toBe('ada');
    expect(personDisplayName({ displayName: '  ', email: null })).toBeNull();
    expect(personDisplayName(undefined)).toBeNull();
  });
});
