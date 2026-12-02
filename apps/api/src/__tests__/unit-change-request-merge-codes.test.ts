// Review system C1: every merge refusal carries a code, and the two git
// failures the host causes reach the global typed errors.
import { describe, expect, test } from 'bun:test';
import { mergeChangeRequestAsActor, mergeNoticeSessionOf, typedGitRefusal } from '../projects/change-request-merge';
import { GitOperationError } from '../projects/git/mirror';
import { actorForUser } from '../iam/actor';

const USER = '00000000-0000-4000-8000-000000000001';
const ACCOUNT = '00000000-0000-4000-8000-000000000002';

function pushError(stderr: string, kind: 'failed' | 'timeout' = 'failed') {
  return new GitOperationError({ kind, message: stderr, gitArgs: ['push', 'origin', 'x:refs/heads/main'], stderr });
}

describe('merge failure codes', () => {
  test('a push the host refused by rule is repository_push_rejected, rethrown for the global handler', () => {
    const error = pushError(' ! [remote rejected] abc -> main (push declined due to repository rule violations)');
    const refusal = typedGitRefusal(error);
    expect(refusal).toMatchObject({ ok: false, status: 409, code: 'repository_push_rejected' });
    expect(refusal?.rethrow).toBe(error);
  });

  test('a git timeout is git_mirror_unavailable 503 with Retry-After', () => {
    const refusal = typedGitRefusal(pushError('', 'timeout'));
    expect(refusal).toMatchObject({ ok: false, status: 503, code: 'git_mirror_unavailable', headers: { 'Retry-After': '10' } });
  });

  test('any other error is not a typed git error', () => {
    expect(typedGitRefusal(new Error('boom'))).toBeNull();
    expect(typedGitRefusal(pushError(' ! [rejected] main -> main (non-fast-forward)'))).toBeNull();
  });

  test('a merged or closed change answers CR_NOT_OPEN with its status, before any git work', async () => {
    for (const status of ['merged', 'closed'] as const) {
      const result = await mergeChangeRequestAsActor({
        actor: actorForUser(USER, ACCOUNT),
        project: { projectId: 'p', accountId: ACCOUNT } as never,
        cr: { crId: 'c', number: 7, status, title: 't', baseRef: 'main', headRef: 'f', originSessionId: null, metadata: {} } as never,
      });
      expect(result).toMatchObject({ ok: false, status: 409, code: 'CR_NOT_OPEN', body: { code: 'CR_NOT_OPEN', status } });
    }
  });
});

describe('serialized review state', () => {
  test('auto_dismissed comes from metadata.auto_dismissed; landed_via and an undo in force too', async () => {
    const { undoFieldsOf } = await import('../projects/change-requests');
    expect(
      undoFieldsOf({
        auto_dismissed: { at: '2026-12-08T09:00:00.000Z', after_days: 7, by_rule: 'review_policy.stale_dismiss_days' },
        landed_via: 'cr-carrier',
        revert: { at: '2026-12-01T10:00:00.000Z', by: USER, commit_sha: 'a'.repeat(40) },
      }),
    ).toMatchObject({
      auto_dismissed: { at: '2026-12-08T09:00:00.000Z', after_days: 7 },
      landed_via: 'cr-carrier',
      reverted_at: '2026-12-01T10:00:00.000Z',
    });
    expect(undoFieldsOf({}).auto_dismissed).toBeNull();
    expect(undoFieldsOf({ revert: { at: 'x', commit_sha: 'a'.repeat(40), reapplied_at: 'y' } }).reverted_at).toBeNull();
  });
});

describe('who hears of a merge', () => {
  const cr = { originSessionId: 'session-1' } as never;

  test("a person's merge tells the session that opened the change", () => {
    expect(mergeNoticeSessionOf({ cr })).toBe('session-1');
    expect(mergeNoticeSessionOf({ cr, automated: false })).toBe('session-1');
  });

  test('an automatic merge wakes no session: Review lists it as merged automatically', () => {
    expect(mergeNoticeSessionOf({ cr, automated: true })).toBeNull();
  });

  test('a change with no session tells nobody', () => {
    expect(mergeNoticeSessionOf({ cr: { originSessionId: null } as never })).toBeNull();
  });
});
