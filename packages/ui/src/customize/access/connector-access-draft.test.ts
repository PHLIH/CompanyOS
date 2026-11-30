import { describe, expect, test } from 'bun:test';
import type { AccessConnector, AgentConnectorAccessCell } from '@kortix/sdk';

import { addableAccounts, draftFromCell, draftToInput, withDefault } from './connector-access-draft';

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
