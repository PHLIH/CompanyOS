import { describe, expect, mock, test } from 'bun:test';
import { RISK_RULES_VERSION } from './change-request-risk';
import { mergeIfStillEligible, type PreMergeDeps } from './review-auto-merge-tick';
import type { PersonalRule } from './review-personal-rules';
import type { ReviewPolicy } from './review-policy';

const HEAD = 'a'.repeat(40);
const OWNER = '00000000-0000-4000-8000-0000000000aa';
const PROJECT = '00000000-0000-4000-8000-0000000000bb';
const CR = '00000000-0000-4000-8000-0000000000cc';
const NOW = new Date('2026-12-01T12:00:00.000Z');
const ago = (m: number) => new Date(NOW.getTime() - m * 60_000).toISOString();

const RULE: ReviewPolicy = {
  reminders: true,
  stale_dismiss_days: 7,
  auto_merge: 'low_risk',
  auto_merge_grace_minutes: 60,
  enabled_by: OWNER,
  enabled_at: ago(24 * 60),
};

/** The change as the pass selected it: open, low risk, ready, past its grace. */
function row(over: Record<string, unknown> = {}, meta: Record<string, unknown> = {}) {
  return {
    crId: CR,
    projectId: PROJECT,
    number: 7,
    status: 'open',
    createdAt: new Date(ago(180)),
    headCommitSha: HEAD,
    metadata: {
      risk: {
        level: 'low', reasons: [], files_changed: 1, lines_changed: 3, ready: true, blocked: null,
        head_sha: HEAD, base_sha: 'b'.repeat(40), rules_version: RISK_RULES_VERSION, computed_at: ago(5),
      },
      auto_merge_clock: { head_sha: HEAD, seen_at: ago(120) },
      ...meta,
    },
    ...over,
  } as never;
}

function deps(over: Partial<PreMergeDeps> = {}) {
  const merge = mock(async () => ({ ok: true as const, body: {} as never }));
  const stopRule = mock(async () => {});
  const all: PreMergeDeps = {
    isLeader: () => true,
    readRule: async () => RULE,
    readPersonalRule: async () => null,
    ownerMayMerge: async () => true,
    stopRule,
    readChange: async () => row(),
    merge: merge as unknown as PreMergeDeps['merge'],
    ...over,
  };
  return { all, merge: (over.merge as typeof merge | undefined) ?? merge, stopRule };
}

const pass = { project: { projectId: PROJECT, accountId: PROJECT, policy: RULE, personal: [] }, row: {} as never, actor: {} as never, ownerName: 'Ada' };
const run = (d: PreMergeDeps) => mergeIfStillEligible({ pass, crId: CR, headSha: HEAD, now: NOW }, d);

describe('mergeIfStillEligible: fresh reads right before the merge', () => {
  test('an unchanged change merges as the owner, automated, on the rated head, with the rule owner name', async () => {
    const d = deps();
    expect(await run(d.all)).toEqual({ kind: 'merged', headSha: HEAD });
    expect(d.merge).toHaveBeenCalledTimes(1);
    const input = (d.merge.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    expect(input).toMatchObject({ automated: true, maxRisk: 'low', expectedHeadSha: HEAD, auto: { enabled_by: OWNER, enabled_by_name: 'Ada', rule: 'workspace' } });
  });

  test('a change a person dismissed after selection is not merged', async () => {
    const d = deps({ readChange: async () => row({ status: 'closed' }) });
    expect(await run(d.all)).toEqual({ kind: 'skip', reason: 'not_open' });
    expect(d.merge).not.toHaveBeenCalled();
  });

  test('a change a person asked for changes on after selection is not merged', async () => {
    const d = deps({ readChange: async () => row({}, { requested_changes: [{ by: OWNER, at: ago(1), note: 'Shorter' }] }) });
    expect(await run(d.all)).toEqual({ kind: 'skip', reason: 'person_acted' });
    expect(d.merge).not.toHaveBeenCalled();
  });

  test('a change merged, deleted or pushed to after selection is not merged', async () => {
    for (const fresh of [row({ status: 'merged' }), null]) {
      const d = deps({ readChange: async () => fresh });
      expect((await run(d.all)).kind).toBe('skip');
      expect(d.merge).not.toHaveBeenCalled();
    }
    // A push: the stored risk names the old head, so the new head is unrated.
    const pushed = deps({ readChange: async () => row({ headCommitSha: 'c'.repeat(40) }) });
    expect(await run(pushed.all)).toEqual({ kind: 'skip', reason: 'risk_unknown' });
    expect(pushed.merge).not.toHaveBeenCalled();
  });

  test('Stop, a new owner or a raised grace pressed during the pass stops the merge', async () => {
    for (const fresh of [null, { ...RULE, enabled_by: 'someone-else' }]) {
      const d = deps({ readRule: async () => fresh });
      expect(await run(d.all)).toEqual({ kind: 'stop' });
      expect(d.merge).not.toHaveBeenCalled();
    }
    const longer = deps({ readRule: async () => ({ ...RULE, auto_merge_grace_minutes: 600 }) });
    expect(await run(longer.all)).toEqual({ kind: 'skip', reason: 'grace' });
    expect(longer.merge).not.toHaveBeenCalled();
  });

  test('an owner who lost the merge permission stops the rule and nothing merges', async () => {
    const d = deps({ ownerMayMerge: async () => false });
    expect(await run(d.all)).toEqual({ kind: 'rule_stopped' });
    expect(d.stopRule).toHaveBeenCalledTimes(1);
    expect(d.merge).not.toHaveBeenCalled();
  });

  test('a process that lost the leader lease stops', async () => {
    const d = deps({ isLeader: () => false });
    expect(await run(d.all)).toEqual({ kind: 'stop' });
    expect(d.merge).not.toHaveBeenCalled();
  });

  test('a refusal comes back with its status and code', async () => {
    const merge = mock(async () => ({ ok: false as const, status: 409 as const, code: 'CR_RISK_NOT_LOW', body: {} }));
    const d = deps({ merge: merge as unknown as PreMergeDeps['merge'] });
    expect(await run(d.all)).toEqual({ kind: 'refused', headSha: HEAD, status: 409, code: 'CR_RISK_NOT_LOW' });
  });
});

describe('mergeIfStillEligible: review v2 person actions', () => {
  test('a reply on the current head after selection is not merged', async () => {
    const d = deps({ readChange: async () => row({}, { replies: [{ at: ago(1), by: OWNER, mode: 'ask', chars: 5, anchors: 0, head_sha: HEAD }] }) });
    expect(await run(d.all)).toEqual({ kind: 'skip', reason: 'replied' });
    expect(d.merge).not.toHaveBeenCalled();
  });

  test('a risk raised above low after selection is not merged', async () => {
    const d = deps({ readChange: async () => row({}, { risk_override: { level: 'high', by: OWNER, at: ago(1), head_sha: HEAD } }) });
    expect(await run(d.all)).toEqual({ kind: 'skip', reason: 'override_not_low' });
    expect(d.merge).not.toHaveBeenCalled();
  });
});

describe('mergeIfStillEligible: a personal rule (workspace rule off)', () => {
  const PERSONAL: PersonalRule = {
    id: 'docs-md', kind: 'auto_merge_path', path_prefix: 'docs/', file_kinds: ['md'], enabled: true, source: 'you', created_at: ago(24 * 60),
  };
  const personal = { ownerId: OWNER, rule: PERSONAL };
  const runPersonal = (d: PreMergeDeps) => mergeIfStillEligible({ pass, crId: CR, headSha: HEAD, now: NOW, personal }, d);
  const inForce = async () => ({ rule: PERSONAL, graceMinutes: 60 });

  test('merges as the rule owner and records the personal rule', async () => {
    const d = deps({ readRule: async () => null, readPersonalRule: inForce });
    expect(await runPersonal(d.all)).toEqual({ kind: 'merged', headSha: HEAD });
    const input = (d.merge.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    expect(input).toMatchObject({ automated: true, maxRisk: 'low', auto: { enabled_by: OWNER, enabled_by_name: 'Ada', rule: 'personal', rule_id: 'docs-md' } });
  });

  test('stops when the workspace rule was turned on, or the personal rule was turned off or changed', async () => {
    for (const over of [
      { readRule: async () => RULE, readPersonalRule: inForce },
      { readRule: async () => null, readPersonalRule: async () => null },
      { readRule: async () => null, readPersonalRule: async () => ({ rule: { ...PERSONAL, path_prefix: 'notes/' }, graceMinutes: 60 }) },
    ] as Partial<PreMergeDeps>[]) {
      const d = deps(over);
      expect(await runPersonal(d.all)).toEqual({ kind: 'stop' });
      expect(d.merge).not.toHaveBeenCalled();
    }
  });

  test('an owner who lost the merge permission ends the pass and touches no workspace rule', async () => {
    const d = deps({ readRule: async () => null, readPersonalRule: inForce, ownerMayMerge: async () => false });
    expect(await runPersonal(d.all)).toEqual({ kind: 'stop' });
    expect(d.stopRule).not.toHaveBeenCalled();
    expect(d.merge).not.toHaveBeenCalled();
  });

  test('the grace counts from when the rule was made', async () => {
    const fresh = { ...PERSONAL, created_at: ago(10) };
    const d = deps({ readRule: async () => null, readPersonalRule: async () => ({ rule: fresh, graceMinutes: 60 }) });
    expect(await mergeIfStillEligible({ pass, crId: CR, headSha: HEAD, now: NOW, personal: { ownerId: OWNER, rule: fresh } }, d.all)).toEqual({ kind: 'skip', reason: 'grace' });
    expect(d.merge).not.toHaveBeenCalled();
  });
});
