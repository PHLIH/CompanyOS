import { beforeEach, expect, mock, test } from 'bun:test';
import { configureKortix } from '../../http/config';
import {
  deleteMyReviewRule,
  getMyReviewRules,
  getReviewPolicy,
  putMyReviewRule,
  updateReviewPolicy,
  type PersonalReviewRule,
  type ReviewPolicy,
} from './review-policy';

let calls: { url: string; method: string; body: unknown }[] = [];
let nextResponse: { status: number; body: unknown } = { status: 200, body: {} };

beforeEach(() => {
  calls = [];
  globalThis.fetch = mock(async (url: unknown, opts: { method?: string; body?: string } = {}) => {
    calls.push({ url: String(url), method: opts.method ?? 'GET', body: opts.body ? JSON.parse(opts.body) : undefined });
    return new Response(JSON.stringify(nextResponse.body), {
      status: nextResponse.status,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
});

configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });

const OFF: ReviewPolicy = {
  reminders: true,
  stale_dismiss_days: 7,
  auto_merge: 'off',
  auto_merge_grace_minutes: 60,
  enabled_by: null,
  enabled_by_name: null,
  enabled_at: null,
  auto_merge_stopped: null,
};

test('getReviewPolicy GETs the workspace review policy', async () => {
  nextResponse = { status: 200, body: { review_policy: OFF } };
  const policy = await getReviewPolicy('P1');
  expect(calls[0]).toEqual({ url: 'http://test.local/workspaces/P1/review-policy', method: 'GET', body: undefined });
  expect(policy).toEqual(OFF);
});

test('updateReviewPolicy PATCHes only the keys it is given and returns the stored policy with who set the rule', async () => {
  const on: ReviewPolicy = {
    ...OFF,
    auto_merge: 'low_risk',
    enabled_by: 'user-1',
    enabled_by_name: 'Ada',
    enabled_at: '2026-12-01T10:00:00.000Z',
  };
  nextResponse = { status: 200, body: { review_policy: on } };
  const policy = await updateReviewPolicy('P1', { auto_merge: 'low_risk' });
  expect(calls[0]).toEqual({ url: 'http://test.local/workspaces/P1/review-policy', method: 'PATCH', body: { auto_merge: 'low_risk' } });
  expect(policy.enabled_by_name).toBe('Ada');
  expect(policy.auto_merge).toBe('low_risk');
});

test('updateReviewPolicy throws the server refusal', async () => {
  nextResponse = { status: 400, body: { error: '`auto_merge` must be "off" or "low_risk".', code: 'REVIEW_POLICY_INVALID' } };
  await expect(updateReviewPolicy('P1', { auto_merge: 'always' as never })).rejects.toThrow('must be "off" or "low_risk"');
});

test('kortix.project(id).review.policy() and .updatePolicy() bind the workspace id', async () => {
  const { createKortix } = await import('../../client/kortix');
  const kortix = createKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });
  nextResponse = { status: 200, body: { review_policy: OFF } };
  await kortix.project('P2').review.policy();
  expect(calls.at(-1)).toMatchObject({ url: 'http://test.local/workspaces/P2/review-policy', method: 'GET' });
  await kortix.project('P2').review.updatePolicy({ auto_merge: 'off' });
  expect(calls.at(-1)).toEqual({ url: 'http://test.local/workspaces/P2/review-policy', method: 'PATCH', body: { auto_merge: 'off' } });
});

const RULE: PersonalReviewRule = {
  id: 'docs-md',
  kind: 'auto_merge_path',
  path_prefix: 'docs/',
  file_kinds: ['md'],
  enabled: true,
  source: 'suggested',
  created_at: '2026-12-02T10:00:00.000Z',
};

test('getMyReviewRules GETs the caller\'s own rules', async () => {
  nextResponse = { status: 200, body: { rules: [RULE] } };
  expect(await getMyReviewRules('P1')).toEqual([RULE]);
  expect(calls[0]).toEqual({ url: 'http://test.local/workspaces/P1/review-policy/me', method: 'GET', body: undefined });
});

test('putMyReviewRule PUTs one rule by id and returns the rules', async () => {
  nextResponse = { status: 200, body: { rules: [RULE] } };
  const rules = await putMyReviewRule('P1', 'docs-md', { path_prefix: 'docs/', file_kinds: ['md'], source: 'suggested' });
  expect(calls[0]).toEqual({
    url: 'http://test.local/workspaces/P1/review-policy/me/rules/docs-md',
    method: 'PUT',
    body: { path_prefix: 'docs/', file_kinds: ['md'], source: 'suggested' },
  });
  expect(rules).toEqual([RULE]);
});

test('deleteMyReviewRule DELETEs one rule and returns the rest', async () => {
  nextResponse = { status: 200, body: { rules: [] } };
  expect(await deleteMyReviewRule('P1', 'docs-md')).toEqual([]);
  expect(calls[0]).toEqual({ url: 'http://test.local/workspaces/P1/review-policy/me/rules/docs-md', method: 'DELETE', body: undefined });
});
