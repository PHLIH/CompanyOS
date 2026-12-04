import { describe, expect, test } from 'bun:test';
import { accessChanged, addedAccess, declaredAccess } from './config-access';

const manifest = (access: Record<string, unknown>) => ({ agents: { worker: { title: 'Worker', access }, sales: { title: 'Sales' } } });

describe('agents.<name>.access: relations declared in kortix.yaml', () => {
  test('agents (use | edit), skills (edit) and push_main become relations of the agent', () => {
    expect(declaredAccess(manifest({ agents: { sales: 'edit', '*': 'use' }, skills: { 'lead-research': 'edit' }, push_main: true }), 'W')).toEqual([
      { agent: 'worker', objectType: 'agent', objectId: 'sales', relation: 'editor' },
      { agent: 'worker', objectType: 'agent', objectId: '*', relation: 'user' },
      { agent: 'worker', objectType: 'skill', objectId: 'lead-research', relation: 'editor' },
      { agent: 'worker', objectType: 'workspace', objectId: 'W', relation: 'git_admin' },
    ]);
  });
  test('an agent naming itself, an unknown level, or push_main false declares nothing', () => {
    expect(declaredAccess(manifest({ agents: { worker: 'edit', sales: 'own' }, skills: { x: 'use' }, push_main: false }), 'W')).toEqual([]);
    expect(declaredAccess({ agents: { worker: 'not a block' } }, 'W')).toEqual([]);
  });
  test('addedAccess lists what the change grants; removing is not a grant', () => {
    const before = manifest({ agents: { sales: 'use' } });
    const after = manifest({ agents: { sales: 'edit' }, push_main: true });
    expect(addedAccess(before, after, 'W').map((d) => `${d.objectType}:${d.objectId}#${d.relation}`)).toEqual(['agent:sales#editor', 'workspace:W#git_admin']);
    expect(addedAccess(after, before, 'W').map((d) => d.relation)).toEqual(['user']);
    expect(addedAccess(after, manifest({}), 'W')).toEqual([]);
  });
  test('accessChanged sees an addition and a removal, and ignores the rest of the block', () => {
    const base = manifest({ agents: { sales: 'edit' } });
    expect(accessChanged(base, manifest({}), 'W')).toBe(true);
    expect(accessChanged(base, { agents: { worker: { title: 'Renamed', access: { agents: { sales: 'edit' } } }, sales: {} } }, 'W')).toBe(false);
  });
});
