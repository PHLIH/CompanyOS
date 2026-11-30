import { describe, expect, test } from 'bun:test';
import type { AccessConnector, AgentConnectorAccessCell } from '@kortix/sdk';

import { addableAccounts, draftFromCell, draftToInput, sameRows, turnOn, withDefault } from './connector-access-draft';

const gmail: AccessConnector = {
  slug: 'gmail',
  name: 'Gmail',
  built_in: false,
  policy_sets: ['read_only'],
  available_accounts: [
    { connection_id: 'c1', label: 'Sales team', owner_type: 'project', is_default: true },
    { connection_id: 'c2', label: 'Support inbox', owner_type: 'project', is_default: false },
    { connection_id: 'c3', label: 'Ops inbox', owner_type: 'project', is_default: false },
  ],
};
const cell = (over: Partial<AgentConnectorAccessCell>): AgentConnectorAccessCell => ({
  granted: true,
  source: 'access',
  policy_set: null,
  accounts: [],
  runs_as: null,
  problem: null,
  ...over,
});

describe('draftFromCell', () => {
  test('access rows edit as they are', () => {
    const draft = draftFromCell(
      gmail,
      cell({
        accounts: [
          { connection_id: 'c1', label: 'Sales team', owner_type: 'project', policy_set: null, default: true },
          { connection_id: 'c2', label: 'Support inbox', owner_type: 'project', policy_set: 'read_only', default: false },
        ],
      }),
    );
    expect(draft).toEqual([
      { connection_id: 'c1', label: 'Sales team', policy_set: null, default: true },
      { connection_id: 'c2', label: 'Support inbox', policy_set: 'read_only', default: false },
    ]);
  });
  test('a kortix.yaml grant starts from the accounts it reaches, under its set', () => {
    const draft = draftFromCell(
      gmail,
      cell({ source: 'manifest', policy_set: 'read_only', accounts: [{ connection_id: 'c1', label: 'Sales team', owner_type: 'project', policy_set: 'read_only', default: true }] }),
    );
    expect(draft).toEqual([{ connection_id: 'c1', label: 'Sales team', policy_set: 'read_only', default: true }]);
  });
  test('a built-in connector is one row with no account', () => {
    expect(draftFromCell({ ...gmail, slug: 'kortix', built_in: true, available_accounts: [] }, cell({ source: 'built_in', policy_set: 'careful' }))).toEqual([
      { connection_id: null, label: '', policy_set: 'careful', default: true },
    ]);
  });
  test('not granted: an empty draft', () => {
    expect(draftFromCell(gmail, cell({ granted: false, source: 'none' }))).toEqual([]);
  });
});

describe('editing', () => {
  const draft = [
    { connection_id: 'c1', label: 'Sales team', policy_set: null, default: true },
    { connection_id: 'c2', label: 'Support inbox', policy_set: 'read_only', default: false },
  ];
  test('addableAccounts: the connector accounts not in the draft', () => {
    expect(addableAccounts(gmail, draft).map((a) => a.label)).toEqual(['Ops inbox']);
  });
  test('withDefault: exactly one default', () => {
    expect(withDefault(draft, 'c2').map((row) => row.default)).toEqual([false, true]);
  });
  test('draftToInput sends ids, rule sets and the default', () => {
    expect(draftToInput(draft)).toEqual([
      { connection_id: 'c1', policy_set: null, default: true },
      { connection_id: 'c2', policy_set: 'read_only', default: false },
    ]);
  });
});

describe('turnOn', () => {
  test('a connector the agent does not hold starts on its default account, default rules', () => {
    expect(turnOn(gmail, cell({ granted: false, source: 'none' }))).toEqual([{ connection_id: 'c1', label: 'Sales team', policy_set: null, default: true }]);
  });
  test('with no account marked default, the first one', () => {
    const accounts = gmail.available_accounts.map((a) => ({ ...a, is_default: false }));
    expect(turnOn({ ...gmail, available_accounts: accounts }, cell({ granted: false, source: 'none' }))[0]?.connection_id).toBe('c1');
  });
  test('no account yet: nothing to turn on', () => {
    expect(turnOn({ ...gmail, available_accounts: [] }, cell({ granted: false, source: 'none' }))).toEqual([]);
  });
  test('a built-in connector has no account to add', () => {
    expect(addableAccounts({ ...gmail, built_in: true }, [])).toEqual([]);
  });
});

describe('sameRows', () => {
  const a = { connection_id: 'c1', label: 'Sales team', policy_set: null, default: true };
  const b = { connection_id: 'c2', label: 'Support inbox', policy_set: 'read_only', default: false };
  test('order does not matter; a changed rule set or default does', () => {
    expect(sameRows([a, b], [b, a])).toBe(true);
    expect(sameRows([a, b], [a, { ...b, policy_set: null }])).toBe(false);
    expect(sameRows([a, b], withDefault([a, b], 'c2'))).toBe(false);
  });
  test('off is null: off equals off, never an empty list', () => {
    expect(sameRows(null, null)).toBe(true);
    expect(sameRows(null, [])).toBe(false);
  });
});
