/**
 * The agent boundary (iam/kortix-rules.ts decideAgentBoundary): an agent changes
 * its own config freely and another agent's config only as a person allows —
 * by default it is refused; the Kortix connector's `@agents` and `@agents.<name>`
 * rules decide, and a workspace `kortix.@agents` rule only tightens them. The
 * agent's own resources (its channels, its session's loops, every automation)
 * are its config too. With no person behind the session it calls another agent
 * only where a person allowed it (`@call`).
 * Only the gate's answer is asserted: the handler behind it does the write.
 */
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { accountMembers, accounts, connectorProjectPolicies, projectSessions, projects, sessionSandboxes } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';

const accountId = crypto.randomUUID();
const projectId = crypto.randomUUID();
const userId = crypto.randomUUID();
const sessionId = crypto.randomUUID();
const salesSessionId = crypto.randomUUID();
let headers: Record<string, string> = {};

beforeAll(async () => {
  await db.insert(accounts).values({ accountId, name: 'synthetic agent boundary' });
  await db.insert(projects).values({ projectId, accountId, name: 'synthetic', repoUrl: 'file:///nonexistent/agent-boundary.git' });
  const { insertIntoView } = await import('./helpers/compat-views');
  await insertIntoView(db, accountMembers, { userId, accountId, accountRole: 'owner' });
  await db.insert(projectSessions).values({ sessionId, projectId, accountId, branchName: sessionId, createdBy: userId, visibility: 'private', status: 'running', origin: 'backend', agentName: 'worker' });
  // Another agent's session, launched by the same person.
  await db.insert(projectSessions).values({ sessionId: salesSessionId, projectId, accountId, branchName: salesSessionId, createdBy: userId, visibility: 'project', status: 'running', origin: 'backend', agentName: 'sales' });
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

test('another agent\'s config is refused by default → 403 agent_boundary', async () => {
  const res = await setConfig('sales');
  expect([res.status, res.body?.code, res.body?.source]).toEqual([403, 'agent_boundary', 'boundary']);
});

test('a workspace rule `kortix.@agents: block` refuses it → 403 agent_boundary', async () => {
  await rule('kortix.@agents', 'block');
  const res = await setConfig('sales');
  expect([res.status, res.body?.code, res.body?.source]).toEqual([403, 'agent_boundary', 'boundary']);
});

test('a workspace rule only tightens: `kortix.@agents.sales: allow` in kortix.yaml is still refused → 403', async () => {
  // Agents can edit kortix.yaml, so its Allow never loosens the boundary. A
  // person allows on the Kortix connector's own rules (`@agents.sales`).
  await rule('kortix.@agents.sales', 'always_run');
  const sales = await setConfig('sales');
  expect([sales.status, sales.body?.code]).toEqual([403, 'agent_boundary']);
});

const call = async (method: string, path: string, body: unknown) => {
  const { app } = await import('../index');
  const res = await app.request(`/v1/workspaces/${projectId}${path}`, { method, headers, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json().catch(() => null)) as Record<string, unknown> | null };
};

test("another agent's resources are its config: its session's loops, a channel the gate cannot place, every automation → 403 agent_boundary", async () => {
  const loop = await call('POST', `/sessions/${salesSessionId}/reminders`, { prompt: 'synthetic', every: '1h' });
  expect([loop.status, loop.body?.code]).toEqual([403, 'agent_boundary']);
  // A number the gate cannot find may be any agent's: refused before the handler.
  const number = await call('PATCH', `/channels/phone/numbers/${crypto.randomUUID()}`, { agent_name: 'worker' });
  expect([number.status, number.body?.code]).toEqual([403, 'agent_boundary']);
  const inbox = await call('DELETE', `/channels/email/inboxes/${crypto.randomUUID()}`, {});
  expect([inbox.status, inbox.body?.code]).toEqual([403, 'agent_boundary']);
  const automations = await call('PATCH', '/automations', { paused: true });
  expect([automations.status, automations.body?.code]).toEqual([403, 'agent_boundary']);
});

test('its own session\'s loops pass the gate', async () => {
  const loop = await call('POST', `/sessions/${sessionId}/reminders`, { prompt: 'synthetic', every: '1h' });
  expect(loop.body?.code).not.toBe('agent_boundary');
});

test('with no person behind the session, starting another agent is refused by default; a workspace rule never allows it', async () => {
  const start = await call('POST', '/sessions', { agent_name: 'sales' });
  expect([start.status, start.body?.code]).toEqual([403, 'agent_boundary']);
  await rule('kortix.@call.sales', 'always_run');
  const still = await call('POST', '/sessions', { agent_name: 'sales' });
  expect([still.status, still.body?.code]).toEqual([403, 'agent_boundary']);
  // Prompting another agent's session is a call too.
  const prompt = await call('POST', `/sessions/${salesSessionId}/prompts`, { text: 'synthetic' });
  expect([prompt.status, prompt.body?.code]).toEqual([403, 'agent_boundary']);
});

test('a secret write names every agent whose grant holds it; a manifest it cannot read counts as every agent → 403 agent_boundary', async () => {
  // This workspace's repository cannot be read: the gate cannot tell who holds the secret, so it refuses.
  const set = await call('POST', '/secrets', { name: 'SYNTHETIC_TOKEN', value: 'synthetic' });
  expect([set.status, set.body?.code]).toEqual([403, 'agent_boundary']);
});
