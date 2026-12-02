import { describe, expect, test } from 'bun:test';

import { allowedTools, customPolicies, customSetName, levelOfSet } from './access-level';

describe('levelOfSet', () => {
  test('the shared presets and an agent’s own picks on one account', () => {
    expect(levelOfSet('read-access', 'worker', 'Sales team')).toBe('read');
    expect(levelOfSet('full-access', 'worker', 'Sales team')).toBe('full');
    expect(levelOfSet('worker-sales-team', 'worker', 'Sales team')).toBe('custom');
  });
  test('another agent’s picks, a hand-named set and no set are not a level', () => {
    expect(levelOfSet('worker-sales-team', 'scout', 'Sales team')).toBeNull();
    expect(levelOfSet('triage', 'worker', 'Sales team')).toBeNull();
    expect(levelOfSet(null, 'worker', 'Sales team')).toBeNull();
  });
});

describe('customSetName', () => {
  test('agent and account as one valid set name', () => {
    expect(customSetName('worker', 'Sales team')).toBe('worker-sales-team');
    expect(customSetName('Sales Bot', 'Support / EU')).toBe('sales-bot-support-eu');
  });
});

describe('own picks', () => {
  test('each picked tool runs; every other tool, a later one included, asks', () => {
    expect(customPolicies(['list_issues'])).toEqual([
      { match: 'list_issues', action: 'always_run' },
      { match: '*', action: 'require_approval' },
    ]);
  });
  test('read back: the picked tools; `*` that runs means every tool', () => {
    expect([...(allowedTools(customPolicies(['a', 'b'])) as Set<string>)]).toEqual(['a', 'b']);
    expect(allowedTools([{ match: '*', action: 'always_run' }])).toBe('all');
  });
  test('a rule with conditions is not a plain approval', () => {
    const allowed = allowedTools([{ match: 'send', action: 'always_run', conditions: [{ arg: 'to', match: '*@example.test' }] }]);
    expect((allowed as Set<string>).has('send')).toBe(false);
  });
});
