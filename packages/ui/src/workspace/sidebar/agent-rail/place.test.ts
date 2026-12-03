import { describe, expect, test } from 'bun:test';

import {
  AGENT_CUSTOMIZE_ROWS,
  MY_KORTIX_PLACE,
  PROJECT_PLACE,
  agentCustomizeRowHref,
  currentAgentCustomizeRow,
  resolvePlace,
  routePlace,
} from './place';

const P = 'p1';

describe('routePlace', () => {
  test("an agent's page and its direct messages are that agent", () => {
    expect(routePlace(`/workspaces/${P}/admin/agents/support`, P)).toEqual({ kind: 'agent', name: 'support' });
    expect(routePlace(`/workspaces/${P}/admin/agents/support?tab=triggers`, P)).toEqual({ kind: 'agent', name: 'support' });
    expect(routePlace(`/workspaces/${P}/admin/agents/inbox%20triage`, P)).toEqual({ kind: 'agent', name: 'inbox triage' });
    expect(routePlace(`/workspaces/${P}/dm/sales`, P)).toEqual({ kind: 'agent', name: 'sales' });
  });

  test("a session is its agent's, which the caller reads", () => {
    expect(routePlace(`/workspaces/${P}/sessions/s1`, P)).toBe('session');
  });

  test('shared pages and the rest of Customize are the project', () => {
    for (const page of ['admin', 'admin/agents', 'admin/skills', 'sessions', 'review', 'drive', 'files', 'apps', 'artifacts', 'goals'])
      expect(routePlace(`/workspaces/${P}/${page}`, P)).toEqual(PROJECT_PLACE);
  });

  test('the home and another project decide nothing', () => {
    expect(routePlace(`/workspaces/${P}`, P)).toBeNull();
    expect(routePlace(`/workspaces/${P}/setup`, P)).toBeNull();
    expect(routePlace(`/workspaces/other/admin/agents/support`, P)).toBeNull();
    expect(routePlace(null, P)).toBeNull();
  });
});

describe('resolvePlace', () => {
  const support = { kind: 'agent', name: 'support' } as const;
  test('a rail pick on this page wins over the route', () => {
    expect(resolvePlace({ routed: PROJECT_PLACE, sessionAgent: null, chosen: support, last: null })).toEqual(support);
  });
  test("a session follows its agent, else the last place", () => {
    expect(resolvePlace({ routed: 'session', sessionAgent: 'sales', chosen: null, last: support })).toEqual({ kind: 'agent', name: 'sales' });
    expect(resolvePlace({ routed: 'session', sessionAgent: null, chosen: null, last: support })).toEqual(support);
  });
  test('the home keeps the last place, and starts on My Kortix', () => {
    expect(resolvePlace({ routed: null, sessionAgent: null, chosen: null, last: PROJECT_PLACE })).toEqual(PROJECT_PLACE);
    expect(resolvePlace({ routed: null, sessionAgent: null, chosen: null, last: null })).toEqual(MY_KORTIX_PLACE);
  });
});

describe('agent Customize rows', () => {
  const path = `/workspaces/${P}/admin/agents/support`;
  test('each row opens an existing tab of the agent page', () => {
    const hrefs = Object.fromEntries(AGENT_CUSTOMIZE_ROWS.map((row) => [row.id, agentCustomizeRowHref(path, row)]));
    expect(hrefs).toEqual({
      instructions: path,
      triggers: `${path}?tab=triggers`,
      connectors: `${path}?tab=access&view=connectors`,
      skills: `${path}?tab=access&view=skills`,
      files: `${path}?tab=access&view=drives`,
      apps: `${path}?tab=access&view=apps`,
      subagents: `${path}?tab=access&view=subagents`,
      people: `${path}?tab=people`,
      runtime: `${path}?tab=runtime&view=model`,
      advanced: `${path}?tab=basics`,
    });
  });

  test('the current row follows the page, and the pages without a row land on their owner', () => {
    expect(currentAgentCustomizeRow('')).toBe('instructions');
    expect(currentAgentCustomizeRow('?tab=triggers')).toBe('triggers');
    expect(currentAgentCustomizeRow('?tab=access&view=secrets')).toBe('connectors');
    expect(currentAgentCustomizeRow('?tab=access&view=permissions')).toBe('connectors');
    expect(currentAgentCustomizeRow('?tab=runtime&view=workspace')).toBe('runtime');
    expect(currentAgentCustomizeRow('?tab=access&view=commands')).toBe('advanced');
    expect(currentAgentCustomizeRow('?tab=people')).toBe('people');
    // Every row's own link makes that row current.
    for (const row of AGENT_CUSTOMIZE_ROWS) expect(currentAgentCustomizeRow(agentCustomizeRowHref('', row).replace(/^[^?]*/, ''))).toBe(row.id);
  });
});
