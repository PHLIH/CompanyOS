import { describe, expect, test } from 'bun:test';
import { RISK_RULES_VERSION, type StoredChangeRisk } from './change-request-risk';
import {
  AUTO_MERGE_DAILY_CAP,
  MAX_RETRYABLE_ATTEMPTS,
  RETRY_AFTER_MS,
  attemptBlocks,
  autoMergeBudget,
  autoMergeEligibility,
  autoMergePolicyHash,
  loopGuardBlocks,
  nextAutoMergeAttempt,
  nextAutoMergeClock,
  personActed,
  personalRuleCovers,
  personalRulesInForce,
  type AutoMergeChange,
} from './review-auto-merge';
import type { PersonalRule } from './review-personal-rules';

const HEAD = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const NOW = new Date('2026-12-01T12:00:00.000Z');
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000);
const POLICY = { auto_merge_grace_minutes: 60, enabled_at: minutesAgo(24 * 60).toISOString() };

function risk(over: Partial<StoredChangeRisk> = {}): StoredChangeRisk {
  return {
    level: 'low',
    reasons: [],
    files_changed: 1,
    lines_changed: 4,
    ready: true,
    blocked: null,
    head_sha: HEAD,
    base_sha: OTHER,
    rules_version: RISK_RULES_VERSION,
    computed_at: minutesAgo(5).toISOString(),
    ...over,
  };
}

/** An open low-risk change, opened 3 h ago, whose head the job saw 2 h ago. */
function change(over: Partial<AutoMergeChange> = {}, meta: Record<string, unknown> = {}): AutoMergeChange {
  return {
    status: 'open',
    createdAt: minutesAgo(180),
    headCommitSha: HEAD,
    metadata: { risk: risk(), auto_merge_clock: { head_sha: HEAD, seen_at: minutesAgo(120).toISOString() }, ...meta },
    ...over,
  };
}

describe('autoMergeEligibility', () => {
  test('an open, low-risk, ready change past its grace period merges, on the rated head', () => {
    expect(autoMergeEligibility(change(), POLICY, NOW)).toMatchObject({ eligible: true, headSha: HEAD });
  });

  test('only open changes with a head', () => {
    expect(autoMergeEligibility(change({ status: 'merged' }), POLICY, NOW)).toEqual({ eligible: false, reason: 'not_open' });
    expect(autoMergeEligibility(change({ status: 'closed' }), POLICY, NOW)).toEqual({ eligible: false, reason: 'not_open' });
    expect(autoMergeEligibility(change({ headCommitSha: null }), POLICY, NOW)).toEqual({ eligible: false, reason: 'no_head' });
  });

  test('only a stored risk of the current head and rules that says low, ready and not blocked', () => {
    expect(autoMergeEligibility(change({}, { risk: undefined }), POLICY, NOW)).toEqual({ eligible: false, reason: 'risk_unknown' });
    expect(autoMergeEligibility(change({}, { risk: risk({ head_sha: OTHER }) }), POLICY, NOW)).toEqual({ eligible: false, reason: 'risk_unknown' });
    expect(autoMergeEligibility(change({}, { risk: risk({ rules_version: RISK_RULES_VERSION - 1 }) }), POLICY, NOW)).toEqual({
      eligible: false,
      reason: 'risk_unknown',
    });
    expect(autoMergeEligibility(change({}, { risk: risk({ level: 'medium' }) }), POLICY, NOW)).toEqual({ eligible: false, reason: 'not_low' });
    expect(autoMergeEligibility(change({}, { risk: risk({ level: 'high' }) }), POLICY, NOW)).toEqual({ eligible: false, reason: 'not_low' });
    expect(autoMergeEligibility(change({}, { risk: risk({ blocked: { code: 'conflict', count: 2 }, ready: false }) }), POLICY, NOW)).toEqual({
      eligible: false,
      reason: 'blocked',
    });
    expect(autoMergeEligibility(change({}, { risk: risk({ ready: false }) }), POLICY, NOW)).toEqual({ eligible: false, reason: 'not_ready' });
  });

  test('the grace period counts from the latest of open, new head seen, reminder-job head and rule turned on', () => {
    // Opened 30 min ago.
    expect(autoMergeEligibility(change({ createdAt: minutesAgo(30) }), POLICY, NOW)).toEqual({ eligible: false, reason: 'grace' });
    // The job saw the current head 59 min ago; at 61 min it merges.
    const seen59 = change({}, { auto_merge_clock: { head_sha: HEAD, seen_at: minutesAgo(59).toISOString() } });
    expect(autoMergeEligibility(seen59, POLICY, NOW)).toEqual({ eligible: false, reason: 'grace' });
    const seen61 = change({}, { auto_merge_clock: { head_sha: HEAD, seen_at: minutesAgo(61).toISOString() } });
    expect(autoMergeEligibility(seen61, POLICY, NOW).eligible).toBe(true);
    // The reminder job saw a new head 10 min ago.
    expect(autoMergeEligibility(change({}, { review_clock: { heads: `${HEAD}|${HEAD}`, head_seen_at: minutesAgo(10).toISOString() } }), POLICY, NOW)).toEqual({
      eligible: false,
      reason: 'grace',
    });
    // The rule was turned on 20 min ago: nothing older merges before 60 min after that.
    expect(autoMergeEligibility(change(), { ...POLICY, enabled_at: minutesAgo(20).toISOString() }, NOW)).toEqual({ eligible: false, reason: 'grace' });
    // A grace of 0 still waits for the job to have seen the head.
    expect(autoMergeEligibility(change({}, { auto_merge_clock: undefined }), { ...POLICY, auto_merge_grace_minutes: 0 }, NOW)).toEqual({
      eligible: false,
      reason: 'grace',
    });
  });

  test('a head the job never saw has not started its grace period, even on an old change', () => {
    const pushed = change({ createdAt: minutesAgo(10 * 24 * 60) }, { auto_merge_clock: { head_sha: OTHER, seen_at: minutesAgo(600).toISOString() } });
    expect(autoMergeEligibility(pushed, POLICY, NOW)).toEqual({ eligible: false, reason: 'grace' });
  });

  test('a change a person acted on is left to people', () => {
    const cases: Record<string, unknown>[] = [
      { requested_changes: [{ by: 'u1', at: minutesAgo(200).toISOString(), note: 'Shorter, please' }] },
      { reopened_at: minutesAgo(200).toISOString() },
      { auto_dismissed: { at: minutesAgo(300).toISOString(), after_days: 7 } },
      { revert: { at: minutesAgo(300).toISOString(), by: 'u1', commit_sha: OTHER } },
    ];
    for (const meta of cases) {
      expect(autoMergeEligibility(change({}, meta), POLICY, NOW)).toEqual({ eligible: false, reason: 'person_acted' });
    }
    expect(personActed({ requested_changes: [] })).toBe(false);
    expect(personActed(null)).toBe(false);
  });

  test('a refusal on the current head is never tried again; a new head is', () => {
    const refused = { head_sha: HEAD, at: minutesAgo(600).toISOString(), code: 'MERGE_CONFLICT', status: 409, count: 1, retryable: false };
    expect(autoMergeEligibility(change({}, { auto_merge_attempt: refused }), POLICY, NOW)).toEqual({ eligible: false, reason: 'failed_on_head' });
    expect(autoMergeEligibility(change({}, { auto_merge_attempt: { ...refused, head_sha: OTHER } }), POLICY, NOW).eligible).toBe(true);
  });
});

describe('attemptBlocks', () => {
  const outage = (over: Record<string, unknown> = {}) => ({
    head_sha: HEAD,
    at: new Date(NOW.getTime() - RETRY_AFTER_MS - 1).toISOString(),
    code: 'git_mirror_unavailable',
    status: 503,
    count: 1,
    retryable: true,
    ...over,
  });

  test('a host outage is tried again after 30 min, at most 3 times on one head', () => {
    expect(attemptBlocks(outage(), HEAD, NOW)).toBe(false);
    expect(attemptBlocks(outage({ at: minutesAgo(10).toISOString() }), HEAD, NOW)).toBe(true);
    expect(attemptBlocks(outage({ count: MAX_RETRYABLE_ATTEMPTS }), HEAD, NOW)).toBe(true);
    expect(attemptBlocks(outage({ count: MAX_RETRYABLE_ATTEMPTS }), OTHER, NOW)).toBe(false);
    expect(attemptBlocks(null, HEAD, NOW)).toBe(false);
  });

  test('the failure record counts attempts per head and marks 502/503 retryable', () => {
    const first = nextAutoMergeAttempt(null, HEAD, { status: 503, code: 'git_mirror_unavailable' }, NOW);
    expect(first).toEqual({ head_sha: HEAD, at: NOW.toISOString(), code: 'git_mirror_unavailable', status: 503, count: 1, retryable: true });
    expect(nextAutoMergeAttempt(first, HEAD, { status: 503, code: 'git_mirror_unavailable' }, NOW).count).toBe(2);
    expect(nextAutoMergeAttempt(first, OTHER, { status: 409, code: 'CR_RISK_NOT_LOW' }, NOW)).toMatchObject({ count: 1, retryable: false });
    expect(nextAutoMergeAttempt(null, HEAD, { status: 403, code: 'forbidden' }, NOW).retryable).toBe(false);
  });
});

describe('nextAutoMergeClock', () => {
  test('the first look at a head records it now; the same head is not written again', () => {
    expect(nextAutoMergeClock({ headCommitSha: HEAD, metadata: {} }, NOW)).toEqual({ head_sha: HEAD, seen_at: NOW.toISOString() });
    expect(nextAutoMergeClock({ headCommitSha: HEAD, metadata: { auto_merge_clock: { head_sha: HEAD, seen_at: minutesAgo(5).toISOString() } } }, NOW)).toBeNull();
    expect(nextAutoMergeClock({ headCommitSha: OTHER, metadata: { auto_merge_clock: { head_sha: HEAD, seen_at: minutesAgo(5).toISOString() } } }, NOW)).toEqual({
      head_sha: OTHER,
      seen_at: NOW.toISOString(),
    });
    expect(nextAutoMergeClock({ headCommitSha: null, metadata: {} }, NOW)).toBeNull();
  });
});

describe('daily cap', () => {
  test(`at most ${AUTO_MERGE_DAILY_CAP} automatic merges per project in 24 h`, () => {
    expect(AUTO_MERGE_DAILY_CAP).toBe(20);
    expect(autoMergeBudget(0)).toBe(20);
    expect(autoMergeBudget(19)).toBe(1);
    expect(autoMergeBudget(20)).toBe(0);
    expect(autoMergeBudget(25)).toBe(0);
  });
});

describe('loopGuardBlocks', () => {
  test('a session a person started, or another trigger started, passes', () => {
    expect(loopGuardBlocks({ triggerSource: null }, NOW)).toBe(false);
    expect(loopGuardBlocks({ triggerSource: 'cron' }, NOW)).toBe(false);
  });

  test('a change_request trigger fired by an automatic merge in the last 24 h blocks; one fired by a person does not', () => {
    expect(loopGuardBlocks({ triggerSource: 'change_request', firedByAutoMergeAt: minutesAgo(60) }, NOW)).toBe(true);
    expect(loopGuardBlocks({ triggerSource: 'change_request', firedByAutoMergeAt: minutesAgo(25 * 60) }, NOW)).toBe(false);
    expect(loopGuardBlocks({ triggerSource: 'change_request', firedByAutoMergeAt: null }, NOW)).toBe(false);
  });

  test('a change_request trigger whose firing merge is unknown blocks (fail closed)', () => {
    expect(loopGuardBlocks({ triggerSource: 'change_request' }, NOW)).toBe(true);
  });
});

describe('autoMergePolicyHash', () => {
  test('changes when the rule owner or the grace changes, and is stable otherwise', () => {
    const base = { auto_merge: 'low_risk' as const, auto_merge_grace_minutes: 60, enabled_by: 'u1', enabled_at: NOW.toISOString() };
    expect(autoMergePolicyHash(base)).toBe(autoMergePolicyHash({ ...base }));
    expect(autoMergePolicyHash(base)).toHaveLength(16);
    expect(autoMergePolicyHash({ ...base, enabled_by: 'u2' })).not.toBe(autoMergePolicyHash(base));
    expect(autoMergePolicyHash({ ...base, auto_merge_grace_minutes: 30 })).not.toBe(autoMergePolicyHash(base));
  });
});

describe('review v2: replies, risk overrides and personal rules', () => {
  const reply = (head: string | undefined, at = minutesAgo(30)) => ({ at: at.toISOString(), by: 'u', mode: 'ask', chars: 10, anchors: 0, ...(head ? { head_sha: head } : {}) });
  const override = (level: string, head = HEAD) => ({ level, by: 'u', by_name: 'Ada', at: minutesAgo(10).toISOString(), note: null, head_sha: head });

  test('a reply on the current head stops the merge, in any mode', () => {
    for (const mode of ['ask', 'changes']) {
      expect(autoMergeEligibility(change({}, { replies: [{ ...reply(HEAD), mode }] }), POLICY, NOW)).toEqual({ eligible: false, reason: 'replied' });
    }
  });

  test('a reply with no recorded head stops the merge (fail closed)', () => {
    expect(autoMergeEligibility(change({}, { replies: [reply(undefined)] }), POLICY, NOW)).toEqual({ eligible: false, reason: 'replied' });
  });

  test('a push after the reply (a new head) lets the change merge again', () => {
    expect(autoMergeEligibility(change({}, { replies: [reply(OTHER)] }), POLICY, NOW)).toMatchObject({ eligible: true });
  });

  test('a valid override above low stops the merge; a stale one does not count', () => {
    expect(autoMergeEligibility(change({}, { risk_override: override('high') }), POLICY, NOW)).toEqual({ eligible: false, reason: 'override_not_low' });
    expect(autoMergeEligibility(change({}, { risk_override: override('medium') }), POLICY, NOW)).toEqual({ eligible: false, reason: 'override_not_low' });
    expect(autoMergeEligibility(change({}, { risk_override: override('high', OTHER) }), POLICY, NOW)).toMatchObject({ eligible: true });
  });

  test('an override lowered to low still needs every other rule: computed low, ready, grace', () => {
    expect(autoMergeEligibility(change({}, { risk_override: override('low') }), POLICY, NOW)).toMatchObject({ eligible: true });
    expect(autoMergeEligibility(change({}, { risk: risk({ level: 'medium' }), risk_override: override('low') }), POLICY, NOW)).toEqual({ eligible: false, reason: 'not_low' });
    expect(autoMergeEligibility(change({}, { risk: risk({ ready: false }), risk_override: override('low') }), POLICY, NOW)).toEqual({ eligible: false, reason: 'not_ready' });
  });

  const rule = (over: Partial<PersonalRule> = {}): PersonalRule => ({
    id: 'docs-md', kind: 'auto_merge_path', path_prefix: 'docs/', file_kinds: ['md', 'pdf'], enabled: true, source: 'you', created_at: minutesAgo(600).toISOString(), ...over,
  });
  const file = (path: string, status = 'A') => ({ path, status, oldMode: status === 'A' ? '000000' : '100644', newMode: '100644' });

  test('a personal rule covers a change only when every file is in its folder and of a listed kind', () => {
    expect(personalRuleCovers(rule(), [file('docs/a.md'), file('docs/sub/b.pdf', 'M')])).toBe(true);
    expect(personalRuleCovers(rule(), [file('docs/a.md'), file('notes/b.md')])).toBe(false);
    expect(personalRuleCovers(rule(), [file('docs/a.md'), file('docs/b.csv')])).toBe(false);
    expect(personalRuleCovers(rule(), [file('docs/a.md', 'D')])).toBe(false);
    expect(personalRuleCovers(rule(), [])).toBe(false);
    expect(personalRuleCovers(rule({ enabled: false }), [file('docs/a.md')])).toBe(false);
    // Never code or steering files, even when a rule lists them.
    expect(personalRuleCovers(rule({ file_kinds: ['ts'] }), [file('docs/a.ts')])).toBe(false);
    expect(personalRuleCovers(rule({ path_prefix: 'agents/' }), [file('agents/a.md')])).toBe(false);
    // A prefix is a folder: docs/ does not cover docs-old/.
    expect(personalRuleCovers(rule({ path_prefix: 'docs/' }), [file('docs-old/a.md')])).toBe(false);
  });

  test('the personal rules in force: enabled ones, by owner; none while the workspace rule is on', () => {
    const meta = (auto: string) => ({
      review_policy: {
        auto_merge: auto,
        personal: { u1: { rules: [rule(), rule({ id: 'off', enabled: false })] }, u2: { rules: [rule({ id: 'x' })] }, u3: { rules: 'bad' } },
      },
    });
    expect(personalRulesInForce(meta('off')).map((r) => [r.ownerId, r.rule.id])).toEqual([['u1', 'docs-md'], ['u2', 'x']]);
    expect(personalRulesInForce(meta('low_risk'))).toEqual([]);
    expect(personalRulesInForce({})).toEqual([]);
  });
});
