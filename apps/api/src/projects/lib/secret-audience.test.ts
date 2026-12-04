import { describe, expect, test } from 'bun:test';
import { secretReachOf, type SecretReach } from './secret-audience';

// Equivalence table: every case the audience distinguishes, with the reach the
// pre-model rule returned. The access model must answer the same.
const user = (id: string) => ({ principalType: 'user', principalId: id });
const group = (id: string) => ({ principalType: 'group', principalId: id });
const agent = (id: string) => ({ principalType: 'service_account', principalId: id });
const everyone = { principalType: 'project', principalId: 'project-1' };

type Grants = Parameters<typeof secretReachOf>[0];
interface Subject {
  personId: string | null;
  groups?: string[];
  agentId: string | null;
}

const cases: Array<[string, Grants, Subject, SecretReach | 'out']> = [
  ['no rows: open to the person', undefined, { personId: 'user-1', agentId: null }, 'open'],
  ['empty rows: open with no subject at all', [], { personId: null, agentId: null }, 'open'],
  ['no rows: open to a caller who is not a member (the project gate decides membership)', [], { personId: 'outsider', agentId: null }, 'open'],
  ['no rows: open to an agent', [], { personId: null, agentId: 'agent-1' }, 'open'],
  ['an everyone row: open with no subject', [everyone], { personId: null, agentId: null }, 'open'],
  ['an everyone row beside a group row: open to a person outside the group', [group('sales'), everyone], { personId: 'user-2', agentId: null }, 'open'],
  ['an everyone row beside a user and an agent row: open, not person', [user('user-1'), agent('agent-1'), everyone], { personId: 'user-1', agentId: 'agent-1' }, 'open'],
  ['a user row names the person', [user('user-1')], { personId: 'user-1', agentId: null }, 'person'],
  ['a user row names another person', [user('user-1')], { personId: 'user-2', agentId: null }, 'out'],
  ['a group row names a group of the person', [group('sales')], { personId: 'user-2', groups: ['sales'], agentId: null }, 'person'],
  ['a group row names no group of the person', [group('sales')], { personId: 'user-2', groups: ['eng'], agentId: null }, 'out'],
  ['a group row and no person (shared session, trigger)', [group('sales')], { personId: null, groups: ['sales'], agentId: 'agent-1' }, 'out'],
  ['an agent row names the agent', [agent('agent-1')], { personId: null, agentId: 'agent-1' }, 'agent'],
  ['an agent row names another agent', [agent('agent-1')], { personId: 'user-1', agentId: 'agent-2' }, 'out'],
  ['the person and the agent both named: person beats agent', [user('user-1'), agent('agent-1')], { personId: 'user-1', agentId: 'agent-1' }, 'person'],
  ['another person and the agent named: agent', [user('user-9'), agent('agent-1')], { personId: 'user-1', agentId: 'agent-1' }, 'agent'],
  ['no session, an agent row names the acting principal', [agent('actor-1')], { personId: 'actor-1', agentId: 'actor-1' }, 'agent'],
  ['no session, a user row names the acting principal', [user('actor-1')], { personId: 'actor-1', agentId: 'actor-1' }, 'person'],
  ['a user row with the agent id does not reach the agent', [user('agent-1')], { personId: null, agentId: 'agent-1' }, 'out'],
  ['an agent row with the person id does not reach the person', [agent('user-1')], { personId: 'user-1', agentId: null }, 'out'],
  ['a workspace admin the rows do not name is out (no admin bypass)', [user('user-1')], { personId: 'admin-1', agentId: null }, 'out'],
  ['a row of an unknown principal kind narrows the value and names nobody', [{ principalType: 'member', principalId: 'user-1' }], { personId: 'user-1', agentId: 'user-1' }, 'out'],
  ['an empty person id never matches an empty user row', [user('')], { personId: '', agentId: null }, 'out'],
  ['an empty agent id never matches an empty agent row', [agent('')], { personId: null, agentId: '' }, 'out'],
  ['no subject at all and a narrowed value', [user('user-1'), group('sales'), agent('agent-1')], { personId: null, agentId: null }, 'out'],
];

describe('secretReachOf: the access model answers what the grant rows answered', () => {
  for (const [name, grants, s, expected] of cases) {
    test(name, () => {
      expect(secretReachOf(grants, { personId: s.personId, groupIds: new Set(s.groups ?? []), agentId: s.agentId })).toBe(expected);
    });
  }
});
