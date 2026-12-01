import { beforeEach, expect, mock, test } from 'bun:test';
import { configureKortix } from '../../http/config';
import { getChangeRequest, listChangeRequests, reapplyChangeRequest, revertChangeRequest, updateChangeRequest } from './change-requests';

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

test('updateChangeRequest PATCHes the title and description and returns the change request', async () => {
  nextResponse = { status: 200, body: { cr_id: 'cr-1', title: 'New title', description: 'Body' } };
  const cr = await updateChangeRequest('P1', 'cr-1', { title: 'New title', description: 'Body' });
  expect(calls[0]).toEqual({
    url: 'http://test.local/workspaces/P1/change-requests/cr-1',
    method: 'PATCH',
    body: { title: 'New title', description: 'Body' },
  });
  expect(cr.title).toBe('New title');
});

test('updateChangeRequest throws when the change request is not open', async () => {
  nextResponse = { status: 409, body: { error: 'Cannot edit a merged change request' } };
  await expect(updateChangeRequest('P1', 'cr-1', { title: 'x' })).rejects.toThrow('Cannot edit a merged change request');
});

// KRTX-2316: the list is one page; `cursor` continues it.
test('listChangeRequests sends limit and cursor and returns next_cursor', async () => {
  nextResponse = { status: 200, body: { change_requests: [], next_cursor: '51' } };
  const page = await listChangeRequests('P1', 'all', { limit: 100, cursor: '101' });
  expect(calls[0].url).toBe('http://test.local/workspaces/P1/change-requests?status=all&limit=100&cursor=101');
  expect(page.next_cursor).toBe('51');
});

// Undo merge (review system C2): one inverse commit on the base, then its inverse.
test('revertChangeRequest POSTs /revert and returns the change request and the revert commit', async () => {
  nextResponse = {
    status: 200,
    body: {
      change_request: { cr_id: 'cr-1', status: 'merged', reverted_at: '2026-12-01T10:00:00.000Z', revert_commit_sha: 'b'.repeat(40) },
      revert: { commit_sha: 'b'.repeat(40) },
    },
  };
  const res = await revertChangeRequest('P1', 'cr-1');
  expect(calls[0]).toEqual({ url: 'http://test.local/workspaces/P1/change-requests/cr-1/revert', method: 'POST', body: {} });
  expect(res.revert.commit_sha).toBe('b'.repeat(40));
  expect(res.change_request.reverted_at).toBe('2026-12-01T10:00:00.000Z');
});

test('reapplyChangeRequest POSTs /reapply and returns the reapply commit', async () => {
  nextResponse = {
    status: 200,
    body: { change_request: { cr_id: 'cr-1', status: 'merged', reverted_at: null }, reapply: { commit_sha: 'c'.repeat(40) } },
  };
  const res = await reapplyChangeRequest('P1', 'cr-1');
  expect(calls[0]).toEqual({ url: 'http://test.local/workspaces/P1/change-requests/cr-1/reapply', method: 'POST', body: {} });
  expect(res.reapply.commit_sha).toBe('c'.repeat(40));
});

test('revertChangeRequest throws the server refusal', async () => {
  nextResponse = { status: 409, body: { error: 'Change request #3 was not merged on its own.', code: 'REVERT_NOT_ATTRIBUTABLE' } };
  await expect(revertChangeRequest('P1', 'cr-1')).rejects.toThrow('was not merged on its own');
});

// Review system C5: a change the review policy dismissed says when and after how many days.
test('getChangeRequest returns auto_dismissed on the change request', async () => {
  nextResponse = {
    status: 200,
    body: { change_request: { cr_id: 'cr-1', status: 'closed', auto_dismissed: { at: '2026-12-08T09:00:00.000Z', after_days: 7 } } },
  };
  const res = await getChangeRequest('P1', 'cr-1');
  const dismissed: { at: string; after_days: number } | null | undefined = res.change_request.auto_dismissed;
  expect(dismissed).toEqual({ at: '2026-12-08T09:00:00.000Z', after_days: 7 });
});
