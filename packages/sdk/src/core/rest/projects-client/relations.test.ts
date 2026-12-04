import { beforeEach, expect, mock, test } from 'bun:test';
import { configureKortix } from '../../http/config';
import { explainWorkspaceAccess, getWorkspaceResourceAccess, grantWorkspaceRelation, listWorkspaceRelations, revokeWorkspaceRelation } from './relations';

let calls: { url: string; method: string; body: unknown }[] = [];
let nextBody: unknown = {};

beforeEach(() => {
  calls = [];
  nextBody = {};
  globalThis.fetch = mock(async (url: unknown, opts: { method?: string; body?: string } = {}) => {
    calls.push({ url: String(url), method: opts.method ?? 'GET', body: opts.body ? JSON.parse(opts.body) : undefined });
    return new Response(JSON.stringify(nextBody), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
});

configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });
const last = () => calls[calls.length - 1]!;

const grant = {
  resource: { type: 'agent' as const, id: 'sales' },
  relation: 'editor',
  subject: { type: 'agent' as const, id: 'worker' },
  source: 'manual',
  granted_by: 'u1',
  created_at: '2026-12-03T00:00:00.000Z',
};

test('listWorkspaceRelations reads one resource, or one subject, as query parameters', async () => {
  nextBody = { grants: [grant] };
  expect(await listWorkspaceRelations('W1', { resource: { type: 'agent', id: 'sales' } })).toEqual([grant]);
  expect(last().url).toBe('http://test.local/workspaces/W1/relations?resource=agent%3Asales');
  await listWorkspaceRelations('W1', { subject: { type: 'members' } });
  expect(last().url).toBe('http://test.local/workspaces/W1/relations?subject=members');
  await listWorkspaceRelations('W1', { subject: { type: 'user', id: 'u2' } });
  expect(last().url).toBe('http://test.local/workspaces/W1/relations?subject=user%3Au2');
});

test('relations name skills and triggers by slug, like agents by name', async () => {
  nextBody = { grants: [] };
  await listWorkspaceRelations('W1', { resource: { type: 'skill', id: 'lead-research' } });
  expect(last().url).toBe('http://test.local/workspaces/W1/relations?resource=skill%3Alead-research');
  const input = { resource: { type: 'trigger' as const, id: 'daily-digest' }, relation: 'editor', subject: { type: 'user' as const, id: 'u2' } };
  nextBody = { grant: { ...input, source: 'manual', granted_by: 'u1', created_at: '2026-12-04T00:00:00.000Z' } };
  await grantWorkspaceRelation('W1', input);
  expect(last().body).toEqual(input);
});

test('getWorkspaceResourceAccess reads one resource\'s relations and whether the caller may change it and who has it', async () => {
  nextBody = { grants: [grant], can_manage: true, can_edit: true };
  expect(await getWorkspaceResourceAccess('W1', { type: 'agent', id: 'sales' })).toEqual({ grants: [grant], can_manage: true, can_edit: true });
  expect(last().url).toBe('http://test.local/workspaces/W1/relations?resource=agent%3Asales');
  nextBody = { grants: [] };
  expect(await getWorkspaceResourceAccess('W1', { type: 'skill', id: 'lead-research' })).toEqual({ grants: [], can_manage: false, can_edit: false });
});

test('grantWorkspaceRelation posts the triple and returns the grant', async () => {
  nextBody = { grant };
  const input = { resource: { type: 'agent' as const, id: 'sales' }, relation: 'editor', subject: { type: 'agent' as const, id: 'worker' } };
  expect(await grantWorkspaceRelation('W1', input)).toEqual(grant);
  expect([last().method, last().url, last().body]).toEqual(['POST', 'http://test.local/workspaces/W1/relations', input]);
});

test('revokeWorkspaceRelation posts the triple to revoke and says whether there was one', async () => {
  nextBody = { revoked: true };
  const input = { resource: { type: 'workspace' as const, id: 'W1' }, relation: 'git_admin', subject: { type: 'user' as const, id: 'u1' } };
  expect(await revokeWorkspaceRelation('W1', input)).toEqual({ revoked: true });
  expect([last().method, last().url, last().body]).toEqual(['POST', 'http://test.local/workspaces/W1/relations/revoke', input]);
});

test('explainWorkspaceAccess posts subject, permission, resource and the person acted for', async () => {
  nextBody = { decision: 'ask', reason: 'r', lines: ['ask: r'], steps: [] };
  const result = await explainWorkspaceAccess('W1', {
    subject: { type: 'agent', id: 'worker' },
    permission: 'can_edit',
    resource: { type: 'agent', id: 'sales' },
    onBehalfOf: { type: 'user', id: 'u2' },
  });
  expect(result.decision).toBe('ask');
  expect(last().body).toEqual({
    subject: { type: 'agent', id: 'worker' },
    permission: 'can_edit',
    resource: { type: 'agent', id: 'sales' },
    on_behalf_of: { type: 'user', id: 'u2' },
  });
});
