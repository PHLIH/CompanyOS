/**
 * The agent boundary (iam/kortix-rules.ts decideBoundary): an agent changes its
 * own config freely and another agent's config only as a person allows —
 * by default it asks; `kortix.@agents` and `kortix.@agents.<name>` rules decide.
 * Only the gate's answer is asserted: the handler behind it writes kortix.yaml.
 */
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { accountMembers, accounts, connectorProjectPolicies, projectSessions, projects, sessionSandboxes } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';

const accountId = crypto.randomUUID();
const projectId = crypto.randomUUID();
const userId = crypto.randomUUID();
const sessionId = crypto.randomUUID();
let headers: Record<string, string> = {};

beforeAll(async () => {
  await db.insert(accounts).values({ accountId, name: 'synthetic agent boundary' });
  await db.insert(projects).values({ projectId, accountId, name: 'synthetic', repoUrl: 'file:///nonexistent/agent-boundary.git' });
  const { insertIntoView } = await import('./helpers/compat-views');
  await insertIntoView(db, accountMembers, { userId, accountId, accountRole: 'owner' });
  await db.insert(projectSessions).values({ sessionId, projectId, accountId, branchName: sessionId, createdBy: userId, visibility: 'private', status: 'running', origin: 'backend' });
  await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId, projectId, status: 'active', config: {}, metadata: {} });
  const { createAccountToken } = await import('../repositories/account-tokens');
  const { ensureAgentServiceAccount } = await import('../repositories/service-accounts');
  const serviceAccountId = await ensureAgentServiceAccount({ accountId, projectId, agentName: 'worker' });
  const token = await createAccountToken({
    accountId, userId, projectId, serviceAccountId, sessionId, name: 'synthetic agent boundary',
    agentGrant: { agent: 'worker', permissions: 'all', connectors: [] },
  });
  headers = { Authorization: `Bearer ${token.secretKey}`, 'content-type': 'application/json' };
});
afterEach(async () => {
  await db.delete(connectorProjectPolicies).where(eq(connectorProjectPolicies.projectId, projectId));
});
afterAll(async () => {
  await db.delete(accounts).where(eq(accounts.accountId, accountId));
});

const setConfig = async (agent: string) => {
  const { app } = await import('../index');
  const res = await app.request(`/v1/workspaces/${projectId}/agents/${agent}/config`, {
    method: 'PUT', headers, body: JSON.stringify({ block: { description: 'synthetic' } }),
  });
  return { status: res.status, body: (await res.json().catch(() => null)) as Record<string, unknown> | null };
};
const rule = (match: string, action: 'always_run' | 'require_approval' | 'block') =>
  db.insert(connectorProjectPolicies).values({ projectId, match, action, position: 0 });

test('its own config passes the gate: the handler answers, not the boundary', async () => {
  const res = await setConfig('worker');
  expect(res.status).not.toBe(202);
  expect(res.body?.code).not.toBe('agent_boundary');
});

test('another agent\'s config is held for a person by default → 202 pending_approval', async () => {
  const res = await setConfig('sales');
  expect([res.status, res.body?.status, res.body?.operation]).toEqual([202, 'pending_approval', 'agents.config.set']);
});

test('a workspace rule `kortix.@agents: block` refuses it → 403 agent_boundary', async () => {
  await rule('kortix.@agents', 'block');
  const res = await setConfig('sales');
  expect([res.status, res.body?.code, res.body?.source]).toEqual([403, 'agent_boundary', 'boundary']);
});

test('`kortix.@agents.sales: allow` lets it through for that agent only', async () => {
  await rule('kortix.@agents.sales', 'always_run');
  const sales = await setConfig('sales');
  expect(sales.status).not.toBe(202);
  expect(sales.body?.code).not.toBe('agent_boundary');
  expect((await setConfig('support')).status).toBe(202);
});
