/**
 * Relations decide for people (apps/api/src/access/resource-step.ts): a
 * member who holds `editor` on agent `sales` edits `sales` through the API,
 * and nothing else; the role step stays the baseline for the workspace.
 *
 *  - Before the grant, the member's edit of `sales` is refused by role (403).
 *  - The owner grants the member `editor` on `sales`; the edit of `sales`
 *    passes the access check, the edit of `ops` is still refused.
 *  - Skills and triggers take relations too; a member may not grant them.
 *  - A group the member is in holds the relation as well as the member.
 *
 * Only the access answer is asserted: the repository behind the routes does not
 * exist, so a request the check lets through fails later (not with a 403).
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { accountGroupMembers, accountGroups, accountMembers, accounts, projects } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';

const accountId = crypto.randomUUID();
const projectId = crypto.randomUUID();
const owner = crypto.randomUUID();
const member = crypto.randomUUID();
const other = crypto.randomUUID();
const groupId = crypto.randomUUID();
const tokens: Record<string, string> = {};

beforeAll(async () => {
  await db.insert(accounts).values({ accountId, name: 'synthetic access people' });
  await db.insert(projects).values({ projectId, accountId, name: 'synthetic', repoUrl: 'file:///nonexistent/access-people.git' });
  const { insertIntoView } = await import('./helpers/compat-views');
  await insertIntoView(db, accountMembers, [
    { userId: owner, accountId, accountRole: 'owner' },
    { userId: member, accountId, accountRole: 'member' },
    { userId: other, accountId, accountRole: 'member' },
  ]);
  await db.insert(accountGroups).values({ groupId, accountId, name: 'synthetic editors' });
  await db.insert(accountGroupMembers).values({ groupId, userId: other });
  const { createAccountToken } = await import('../repositories/account-tokens');
  tokens.owner = (await createAccountToken({ accountId, userId: owner, name: 'synthetic owner key' })).secretKey;
  tokens.member = (await createAccountToken({ accountId, userId: member, name: 'synthetic member key' })).secretKey;
  tokens.other = (await createAccountToken({ accountId, userId: other, name: 'synthetic other key' })).secretKey;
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
const edit = (token: string, agent: string) => call(token, 'PUT', `/agents/${agent}/config`, { enabled: true });
const grant = (token: string, resource: { type: string; id: string }, relation: string, subject: Record<string, string>) =>
  call(token, 'POST', '/relations', { resource, relation, subject });

test('a member without a relation may not edit agent sales → 403 by role', async () => {
  expect((await edit(tokens.member!, 'sales')).status).toBe(403);
});

test('the owner grants the member editor on sales; the member edits sales, and still not ops', async () => {
  expect((await grant(tokens.owner!, { type: 'agent', id: 'sales' }, 'editor', { type: 'user', id: member })).status).toBe(200);
  expect((await edit(tokens.member!, 'sales')).status).not.toBe(403);
  expect((await call(tokens.member!, 'PUT', '/agents/sales/scope', { connectors: [] })).status).not.toBe(403);
  expect((await edit(tokens.member!, 'ops')).status).toBe(403);
});

test('an editor may not share: granting on sales needs its owner or a workspace admin → 403', async () => {
  const res = await grant(tokens.member!, { type: 'agent', id: 'sales' }, 'editor', { type: 'user', id: other });
  expect([res.status, res.body?.code]).toEqual([403, 'access_manage_required']);
});

test('an owner shares: the owner relation on ops lets the member grant on ops', async () => {
  expect((await grant(tokens.owner!, { type: 'agent', id: 'ops' }, 'owner', { type: 'user', id: member })).status).toBe(200);
  expect((await edit(tokens.member!, 'ops')).status).not.toBe(403);
  expect((await grant(tokens.member!, { type: 'agent', id: 'ops' }, 'editor', { type: 'group', id: groupId })).status).toBe(200);
});

test('a group holds the relation for its members: a member of the group edits ops', async () => {
  expect((await edit(tokens.other!, 'ops')).status).not.toBe(403);
  expect((await edit(tokens.other!, 'sales')).status).toBe(403);
});

test('skills and triggers take owner and editor; the list reads them back', async () => {
  expect((await grant(tokens.owner!, { type: 'skill', id: 'lead-research' }, 'editor', { type: 'user', id: member })).status).toBe(200);
  expect((await grant(tokens.owner!, { type: 'trigger', id: 'daily-digest' }, 'owner', { type: 'user', id: member })).status).toBe(200);
  const res = await call(tokens.member!, 'GET', `/relations?subject=user:${member}`);
  expect(res.body?.grants.map((g: any) => `${g.resource.type}:${g.resource.id}#${g.relation}`).sort()).toEqual([
    'agent:ops#owner',
    'agent:sales#editor',
    'skill:lead-research#editor',
    'trigger:daily-digest#owner',
  ]);
  const user = await grant(tokens.owner!, { type: 'skill', id: 'lead-research' }, 'user', { type: 'user', id: member });
  expect([user.status, user.body?.code]).toEqual([400, 'access_invalid']);
});

test('revoking the relation returns the member to the role answer → 403', async () => {
  const res = await call(tokens.owner!, 'POST', '/relations/revoke', { resource: { type: 'agent', id: 'sales' }, relation: 'editor', subject: { type: 'user', id: member } });
  expect(res.body).toEqual({ revoked: true });
  expect((await edit(tokens.member!, 'sales')).status).toBe(403);
});
