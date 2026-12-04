import { describe, expect, test } from 'bun:test';
import { audienceReachOf } from './connection-audience';

const noGroups = new Set<string>();

describe('audienceReachOf', () => {
  test('an account nobody narrowed is open', () => {
    expect(audienceReachOf(undefined, 'user-1', noGroups)).toBe('open');
    expect(audienceReachOf([], null, noGroups)).toBe('open');
  });

  test('a grant to everyone in the project keeps it open, beside any other grant', () => {
    const grants = [
      { principalType: 'group', principalId: 'sales' },
      { principalType: 'project', principalId: 'project-1' },
    ];
    expect(audienceReachOf(grants, 'user-1', noGroups)).toBe('open');
    expect(audienceReachOf(grants, null, noGroups)).toBe('open');
  });

  test('a narrowed account names a member directly or through a group', () => {
    const grants = [
      { principalType: 'user', principalId: 'user-1' },
      { principalType: 'group', principalId: 'sales' },
    ];
    expect(audienceReachOf(grants, 'user-1', noGroups)).toBe('in');
    expect(audienceReachOf(grants, 'user-2', new Set(['sales']))).toBe('in');
    expect(audienceReachOf(grants, 'user-2', new Set(['eng']))).toBe('out');
  });

  test('an unattended run is in no narrowed audience', () => {
    const grants = [{ principalType: 'group', principalId: 'sales' }];
    expect(audienceReachOf(grants, null, new Set(['sales']))).toBe('out');
  });

  test('a grant to the calling agent reaches every session of that agent, even when its person is named too', () => {
    const grants = [
      { principalType: 'user', principalId: 'user-1' },
      { principalType: 'service_account', principalId: 'agent-1' },
    ];
    // The agent grant reaches shared sessions; the person's own grant only a
    // private one. Both name the call, so the broader reach applies.
    expect(audienceReachOf(grants, 'user-1', noGroups, 'agent-1')).toBe('agent');
    expect(audienceReachOf(grants, 'user-2', noGroups, 'agent-1')).toBe('agent');
    expect(audienceReachOf(grants, 'user-1', noGroups, 'agent-2')).toBe('in');
    expect(audienceReachOf(grants, 'user-2', noGroups, 'agent-2')).toBe('out');
  });
});

// Equivalence table: every case the audience distinguishes, with the reach the
// pre-model rule returned. The access model must answer the same.
describe('audienceReachOf: the access model answers what the grant rows answered', () => {
  const user = (id: string) => ({ principalType: 'user', principalId: id });
  const group = (id: string) => ({ principalType: 'group', principalId: id });
  const agent = (id: string) => ({ principalType: 'service_account', principalId: id });
  const everyone = { principalType: 'project', principalId: 'project-1' };
  type Grants = Parameters<typeof audienceReachOf>[0];
  const cases: Array<[string, Grants, string | null, string[], string | null, ReturnType<typeof audienceReachOf>]> = [
    ['no rows: open to the person', undefined, 'user-1', [], null, 'open'],
    ['empty rows: open with no person and no agent', [], null, [], null, 'open'],
    ['no rows: open to a caller who is not a member (the project gate decides membership)', [], 'outsider', [], null, 'open'],
    ['no rows: open to an agent', [], null, [], 'agent-1', 'open'],
    ['an everyone row: open with no person', [everyone], null, [], null, 'open'],
    ['an everyone row beside a group row: open to a person outside the group', [group('sales'), everyone], 'user-2', [], null, 'open'],
    ['an everyone row beside a user and an agent row: open', [user('user-1'), agent('agent-1'), everyone], 'user-1', [], 'agent-1', 'open'],
    ['a user row names the person', [user('user-1')], 'user-1', [], null, 'in'],
    ['a user row names another person', [user('user-1')], 'user-2', [], null, 'out'],
    ['a group row names a group of the person', [group('sales')], 'user-2', ['sales'], null, 'in'],
    ['a group row names no group of the person', [group('sales')], 'user-2', ['eng'], null, 'out'],
    ['a group row and no person (unattended run)', [group('sales')], null, ['sales'], null, 'out'],
    ['an agent row names the agent', [agent('agent-1')], null, [], 'agent-1', 'agent'],
    ['an agent row names another agent', [agent('agent-1')], 'user-1', [], 'agent-2', 'out'],
    ['the person and the agent both named: agent beats person', [user('user-1'), agent('agent-1')], 'user-1', [], 'agent-1', 'agent'],
    ['the person named, another agent calls: in', [user('user-1'), agent('agent-1')], 'user-1', [], 'agent-2', 'in'],
    ['a user row with the agent id does not reach the agent', [user('agent-1')], null, [], 'agent-1', 'out'],
    ['an agent row with the person id does not reach the person', [agent('user-1')], 'user-1', [], null, 'out'],
    ['a workspace admin the rows do not name is out (no admin bypass)', [user('user-1')], 'admin-1', [], null, 'out'],
    ['a row of an unknown principal kind narrows the account and names nobody', [{ principalType: 'member', principalId: 'user-1' }], 'user-1', [], 'user-1', 'out'],
    ['an empty person id never matches an empty user row', [user('')], '', [], null, 'out'],
    ['an empty agent id never matches an empty agent row', [agent('')], null, [], '', 'out'],
  ];
  for (const [name, grants, userId, groups, agentId, expected] of cases) {
    test(name, () => expect(audienceReachOf(grants, userId, new Set(groups), agentId)).toBe(expected));
  }
});
