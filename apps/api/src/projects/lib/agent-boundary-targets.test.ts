/**
 * Whose config a skill change touches: every agent that holds the skill. The
 * agent boundary refuses a change that reaches another agent.
 */
import { describe, expect, test } from 'bun:test';
import { AGENT_BOUNDARY_OPERATIONS, AGENT_CALL_EXEMPT, AGENT_CALL_OPERATIONS, agentBoundaryKind, holdsSkill, runtimeTargetAgent, skillOfFolder } from './agent-boundary-targets';

describe('holdsSkill', () => {
  test('`*` and `all` hold every skill, a new one included', () => {
    expect(holdsSkill('*', 'report')).toBe(true);
    expect(holdsSkill('all', 'report')).toBe(true);
    expect(holdsSkill(['*'], 'report')).toBe(true);
  });

  test('a list holds the skills it names', () => {
    expect(holdsSkill(['report', 'deploy'], 'report')).toBe(true);
    expect(holdsSkill(['deploy'], 'report')).toBe(false);
  });

  test('`{ exclude }` holds every skill it does not exclude', () => {
    expect(holdsSkill({ exclude: ['deploy'] }, 'report')).toBe(true);
    expect(holdsSkill({ exclude: ['report'] }, 'report')).toBe(false);
  });

  test('an absent grant or `none` holds no skill', () => {
    expect(holdsSkill(undefined, 'report')).toBe(false);
    expect(holdsSkill('none', 'report')).toBe(false);
  });
});

test('a skill folder names its skill by its last segment', () => {
  expect(skillOfFolder('.agents/skills/report')).toBe('report');
  expect(skillOfFolder('skills/report/')).toBe('report');
  expect(skillOfFolder(undefined)).toBe('');
});

test('every agent-config write an agent may call names whose config it changes', async () => {
  const { readFileSync } = await import('node:fs');
  const catalog = JSON.parse(readFileSync(new URL('../../../../../tests/spec/operations.generated.json', import.meta.url), 'utf8'));
  const ops: { operation_id?: string; method: string; action: string; exposure: string }[] = Array.isArray(catalog) ? catalog : catalog.operations;
  const CONFIG_ACTIONS = /^project\.(agent\.write|skill\.write|trigger\.(create|update|delete)|file\.write)$/;
  // A write that lands on the config head, whatever its action.
  const CONFIG_HEAD = /^config\.(changes|restore|versions)\./;
  // Writes of an agent's own config or of something that configures one; using an agent is not configuring it.
  const missing = ops
    .filter((op) => op.exposure === 'agent' && op.method !== 'GET' && (CONFIG_ACTIONS.test(op.action) || CONFIG_HEAD.test(op.operation_id ?? '')))
    .map((op) => op.operation_id ?? '')
    .filter((id) => !AGENT_BOUNDARY_OPERATIONS.has(id));
  expect([...new Set(missing)]).toEqual([]);
  for (const id of ['files.content.set', 'config.changes.create', 'config.restore', 'config.versions.revert', 'git.repository.replace', 'secrets.set', 'secrets.delete', 'secrets.strategy.set']) {
    expect(AGENT_BOUNDARY_OPERATIONS.has(id)).toBe(true);
  }
});

test('every write to the resources one agent owns names that agent, whatever its IAM action', async () => {
  const { readFileSync } = await import('node:fs');
  const catalog = JSON.parse(readFileSync(new URL('../../../../../tests/spec/operations.generated.json', import.meta.url), 'utf8'));
  const ops: { operation_id?: string; method: string; path: string; exposure: string }[] = Array.isArray(catalog) ? catalog : catalog.operations;
  // The resources one agent owns: its channels, its session's loops, the folders it mounts, the automations that run it.
  const AGENT_RESOURCES = [
    /\/channels\/phone\/numbers(\/|$)/,
    /\/channels\/email\/inboxes(\/|$)/,
    /\/channels\/bindings\//,
    /\/sessions\/:sessionId\/reminders(\/|$)/,
    /\/drives\/:driveId\/access(\/|$)/,
    /\/automations$/,
  ];
  const missing = ops
    .filter((op) => op.exposure === 'agent' && op.method !== 'GET' && AGENT_RESOURCES.some((re) => re.test(op.path)))
    .map((op) => op.operation_id ?? '')
    .filter((id) => !AGENT_BOUNDARY_OPERATIONS.has(id) && !AGENT_CALL_OPERATIONS.has(id));
  expect([...new Set(missing)]).toEqual([]);
  // Loops are triggers of the session's agent: configuring, not calling, it.
  for (const id of ['sessions.reminders.create', 'sessions.reminders.update', 'sessions.reminders.delete']) expect(agentBoundaryKind(id)).toBe('configure');
  expect(agentBoundaryKind('sessions.reminders.run')).toBe('call');
});

test('every write an agent may call that starts, prompts or wakes an agent names the agents it calls', async () => {
  const { readFileSync } = await import('node:fs');
  const catalog = JSON.parse(readFileSync(new URL('../../../../../tests/spec/operations.generated.json', import.meta.url), 'utf8'));
  const ops: { operation_id?: string; method: string; action: string; exposure: string }[] = Array.isArray(catalog) ? catalog : catalog.operations;
  const RUN_ACTIONS = new Set(['project.session.start', 'project.trigger.fire']);
  const missing = ops
    .filter((op) => op.exposure === 'agent' && op.method !== 'GET' && RUN_ACTIONS.has(op.action))
    .map((op) => op.operation_id ?? '')
    .filter((id) => !AGENT_CALL_OPERATIONS.has(id) && !AGENT_CALL_EXEMPT.has(id) && !AGENT_BOUNDARY_OPERATIONS.has(id));
  expect([...new Set(missing)]).toEqual([]);
  for (const id of AGENT_CALL_EXEMPT) expect(AGENT_CALL_OPERATIONS.has(id)).toBe(false);
  // No operation is both: configuring and calling are separate settings.
  for (const id of AGENT_CALL_OPERATIONS) expect(AGENT_BOUNDARY_OPERATIONS.has(id)).toBe(false);
  expect(agentBoundaryKind('sessions.create')).toBe('call');
  expect(agentBoundaryKind('agents.config.set')).toBe('configure');
  expect(agentBoundaryKind('sessions.list')).toBeNull();
});

test('a runtime trigger target: an App route runs no agent, an agent runs that agent, any other shape is every agent', async () => {
  const noProject = async () => null;
  expect(await runtimeTargetAgent({ app: 'billing' }, noProject)).toEqual([]);
  expect(await runtimeTargetAgent({ agent: 'sales' }, noProject)).toEqual(['sales']);
  expect(await runtimeTargetAgent({ agent: 'sales', app: 'x', session_id: 'y' }, noProject)).toEqual(['*']);
  expect(await runtimeTargetAgent(undefined, noProject)).toEqual(['*']);
  // A session target names that session's agent; a session it cannot read is every agent.
  expect(await runtimeTargetAgent({ session_id: 'not-a-session' }, noProject)).toEqual(['*']);
});
