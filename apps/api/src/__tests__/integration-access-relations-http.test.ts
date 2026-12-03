/**
 * The access relations over HTTP (apps/api/src/access/): who edits an agent,
 * for people and agents alike, and what the agent boundary does with it.
 *
 *  - The owner grants `worker` the `editor` relation on agent `sales`; the
 *    list reads it back; `worker` (run by the owner) then edits `sales`.
 *  - Run by a member who may not edit `sales`, the same edit asks (delegation).
 *  - A member may not grant; an agent's grant waits for a person (governance).
 *  - Explain names the tuple that allows it; revoke returns the edit to Ask.
 *  - `git_admin` on the workspace is the relation behind a push to the default branch.
 *
 * Only the gate's answer is asserted for the edits: the handler behind it writes kortix.yaml.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { accountMembers, accounts, projectSessions, projects, sessionSandboxes } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';

const accountId = crypto.randomUUID();
const projectId = crypto.randomUUID();
const owner = crypto.randomUUID();
const member = crypto.randomUUID();
const tokens: Record<string, string> = {};

async function agentSession(name: string, launcher: string): Promise<string> {
  const sessionId = crypto.randomUUID();
  await db.insert(projectSessions).values({ sessionId, projectId, accountId, branchName: sessionId, createdBy: launcher, visibility: 'private', status: 'running', origin: 'backend' });
  await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId, projectId, status: 'active', config: {}, metadata: {} });
  const { createAccountToken } = await import('../repositories/account-tokens');
  const { ensureAgentServiceAccount } = await import('../repositories/service-accounts');
  const serviceAccountId = await ensureAgentServiceAccount({ accountId, projectId, agentName: name });
  const token = await createAccountToken({
    accountId, userId: launcher, projectId, serviceAccountId, sessionId, name: `synthetic ${name}`,
    agentGrant: { agent: name, permissions: 'all', connectors: [] },
  });
  return token.secretKey;
}

beforeAll(async () => {
  await db.insert(accounts).values({ accountId, name: 'synthetic access relations' });
  await db.insert(projects).values({ projectId, accountId, name: 'synthetic', repoUrl: 'file:///nonexistent/access-relations.git' });
  const { insertIntoView } = await import('./helpers/compat-views');
  await insertIntoView(db, accountMembers, [
    { userId: owner, accountId, accountRole: 'owner' },
    { userId: member, accountId, accountRole: 'member' },
  ]);
  const { createAccountToken } = await import('../repositories/account-tokens');
  const { ensureAgentServiceAccount } = await import('../repositories/service-accounts');
  tokens.owner = (await createAccountToken({ accountId, userId: owner, name: 'synthetic owner key' })).secretKey;
  tokens.member = (await createAccountToken({ accountId, userId: member, name: 'synthetic member key' })).secretKey;
  tokens.workerByOwner = await agentSession('worker', owner);
  tokens.workerByMember = await agentSession('worker', member);
  // A key that acts as the agent, with no session: its token's user is the agent's service account; its creator is the person.
  const serviceAccountId = await ensureAgentServiceAccount({ accountId, projectId, agentName: 'worker' });
  tokens.workerKey = (await createAccountToken({ accountId, userId: serviceAccountId, projectId, serviceAccountId, createdBy: owner, name: 'synthetic worker key', agentGrant: { agent: 'worker', permissions: 'all', connectors: [] } })).secretKey;
});
afterAll(async () => {
  await db.delete(accounts).where(eq(accounts.accountId, accountId));
});

async function call(token: string, method: string, path: string, body?: unknown) {
  const { app } = await import('../index');
  const res = await app.request(`/v1/workspaces/${projectId}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: (await res.json().catch(() => null)) as Record<string, any> | null };
}
const editorOfSales = { resource: { type: 'agent', id: 'sales' }, relation: 'editor', subject: { type: 'agent', id: 'worker' } };
const editSales = (token: string) => call(token, 'PUT', '/agents/sales/config', { description: 'synthetic' });

test('without a relation, worker editing sales asks a person (202)', async () => {
  const res = await editSales(tokens.workerByOwner!);
  expect([res.status, res.body?.status]).toEqual([202, 'pending_approval']);
});

test('a member may not grant a relation on an agent → 403 access_manage_required', async () => {
  const res = await call(tokens.member!, 'POST', '/relations', editorOfSales);
  expect([res.status, res.body?.code]).toEqual([403, 'access_manage_required']);
});

test('an agent granting a relation waits for a person (202): grants are governance', async () => {
  const res = await call(tokens.workerByOwner!, 'POST', '/relations', editorOfSales);
  expect([res.status, res.body?.status, res.body?.operation]).toEqual([202, 'pending_approval', 'relations.grant']);
});

test('the owner grants worker editor on sales → 200, and the list reads it back by resource and by subject', async () => {
  const res = await call(tokens.owner!, 'POST', '/relations', editorOfSales);
  expect(res.status).toBe(200);
  expect(res.body?.grant).toMatchObject({ resource: { type: 'agent', id: 'sales' }, relation: 'editor', subject: { type: 'agent', id: 'worker' }, granted_by: owner });
  const byResource = await call(tokens.member!, 'GET', '/relations?resource=agent:sales');
  expect(byResource.body?.grants).toHaveLength(1);
  const bySubject = await call(tokens.owner!, 'GET', '/relations?subject=agent:worker');
  expect(bySubject.body?.grants.map((g: any) => `${g.resource.type}:${g.resource.id}#${g.relation}`)).toEqual(['agent:sales#editor']);
});

test('with the relation, worker run by the owner edits sales: the gate lets it through', async () => {
  const res = await editSales(tokens.workerByOwner!);
  expect(res.status).not.toBe(202);
  expect(res.body?.code).not.toBe('agent_boundary');
});

test('a key that acts as worker, created by the owner, edits sales: delegation reads the key\'s creator', async () => {
  const res = await editSales(tokens.workerKey!);
  expect(res.status).not.toBe(202);
  expect(res.body?.code).not.toBe('agent_boundary');
});

test('delegation: worker run by a member who may not edit sales still asks (202)', async () => {
  const res = await editSales(tokens.workerByMember!);
  expect([res.status, res.body?.status]).toEqual([202, 'pending_approval']);
});

test('explain names the tuple that allows it, and the delegation step that asks', async () => {
  const allow = await call(tokens.owner!, 'POST', '/relations/explain', { subject: { type: 'agent', id: 'worker' }, permission: 'can_edit', resource: { type: 'agent', id: 'sales' } });
  expect(allow.body?.decision).toBe('allow');
  expect(allow.body?.lines.join('\n')).toContain(`agent:${projectId}/sales#editor@agent:${projectId}/worker`);
  const ask = await call(tokens.owner!, 'POST', '/relations/explain', {
    subject: { type: 'agent', id: 'worker' }, permission: 'can_edit', resource: { type: 'agent', id: 'sales' }, on_behalf_of: { type: 'user', id: member },
  });
  expect(ask.body?.decision).toBe('ask');
});

test('git_admin on the workspace: granted by the owner, explained as the push permission', async () => {
  const grant = await call(tokens.owner!, 'POST', '/relations', { resource: { type: 'workspace', id: projectId }, relation: 'git_admin', subject: { type: 'agent', id: 'worker' } });
  expect(grant.status).toBe(200);
  const res = await call(tokens.owner!, 'POST', '/relations/explain', { subject: { type: 'agent', id: 'worker' }, permission: 'can_push_default_branch', resource: { type: 'workspace', id: projectId } });
  expect(res.body?.decision).toBe('allow');
});

test('an invalid relation → 400 access_invalid', async () => {
  const res = await call(tokens.owner!, 'POST', '/relations', { resource: { type: 'agent', id: 'sales' }, relation: 'git_admin', subject: { type: 'agent', id: 'worker' } });
  expect([res.status, res.body?.code]).toEqual([400, 'access_invalid']);
});

test('revoke → revoked; worker editing sales asks again; a second revoke finds nothing', async () => {
  const res = await call(tokens.owner!, 'POST', '/relations/revoke', editorOfSales);
  expect(res.body).toEqual({ revoked: true });
  expect((await editSales(tokens.workerByOwner!)).status).toBe(202);
  expect((await call(tokens.owner!, 'POST', '/relations/revoke', editorOfSales)).body).toEqual({ revoked: false });
});
