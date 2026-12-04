import { describe, expect, test } from 'bun:test';

import { MODEL, authorize, check, checkSync, explain, memoryStore, parseTuple, type Policy, type SubjectRef } from './index';

/** A synthetic workspace: account acme, workspace w, agents worker and sales, an SSO group, a folder tree. */
const TUPLES = [
  'workspace:w#account@account:acme',
  'account:acme#owner@user:olga',
  'account:acme#admin@user:ada',
  'workspace:w#member@user:mia',
  'workspace:w#member@group:eng#member',
  'group:eng#member@user:gus',
  'agent:w/worker#workspace@workspace:w',
  'agent:w/worker#self@agent:w/worker',
  'agent:w/sales#workspace@workspace:w',
  'agent:w/sales#self@agent:w/sales',
  'agent:w/sales#owner@user:mia',
  'agent:w/sales#user@workspace:w#member',
  'skill:w/research#workspace@workspace:w',
  'workspace:w#skill_user@agent:w/worker',
  'trigger:w/nightly#agent@agent:w/sales',
  'folder:w/Shared#parent@workspace:w',
  'folder:w/Shared/Plans#parent@folder:w/Shared',
  'folder:w/Shared#viewer@workspace:w#member',
  'folder:w/Shared/Plans#editor@agent:w/worker',
  'artifact:deck#workspace@workspace:w',
  'artifact:deck#owner@user:mia',
  'workspace:w#artifact_manager@user:gus',
  'artifact:report#workspace@workspace:w',
  'artifact:report#owner@user:mia',
  'artifact:report#viewer@workspace:w#member',
].map(parseTuple);

const store = memoryStore(TUPLES);
const user = (id: string): SubjectRef => ({ type: 'user', id });
const agent = (name: string): SubjectRef => ({ type: 'agent', id: `w/${name}` });
const allowed = async (subject: SubjectRef, relation: string, object: string) => {
  const [type, id] = object.split(/:(.*)/s) as [string, string];
  return (await check(MODEL, store, { object: { type, id }, relation, subject })).allowed;
};

describe('the model', () => {
  const cases: Array<[string, SubjectRef, string, string, boolean]> = [
    ['an agent edits itself', agent('worker'), 'can_edit', 'agent:w/worker', true],
    ['an agent does not edit another agent without a tuple', agent('worker'), 'can_edit', 'agent:w/sales', false],
    ['the account owner administers every workspace of the account', user('olga'), 'can_administer', 'workspace:w', true],
    ['an account admin edits every agent', user('ada'), 'can_edit', 'agent:w/sales', true],
    ['the agent owner edits it', user('mia'), 'can_edit', 'agent:w/sales', true],
    ['a member does not edit an agent they do not own', user('gus'), 'can_edit', 'agent:w/sales', false],
    ['a group member uses an agent shared with every member', user('gus'), 'can_use', 'agent:w/sales', true],
    ['an agent uses every skill through a workspace-wide grant', agent('worker'), 'can_use', 'skill:w/research', true],
    ['… but does not edit it', agent('worker'), 'can_edit', 'skill:w/research', false],
    ["a trigger is editable by its agent's editors", user('mia'), 'can_edit', 'trigger:w/nightly', true],
    ["a trigger fires for its agent's users", user('gus'), 'can_fire', 'trigger:w/nightly', true],
    ['a folder viewer grant reaches the subfolders', user('mia'), 'can_view', 'folder:w/Shared/Plans', true],
    ['an editor of a subfolder does not edit the parent', agent('worker'), 'can_edit', 'folder:w/Shared', false],
    ['only admins push the default branch', user('mia'), 'can_push_default_branch', 'workspace:w', false],
    ['admins push the default branch', user('ada'), 'can_push_default_branch', 'workspace:w', true],
    ['the owner views a private artifact', user('mia'), 'can_view', 'artifact:deck', true],
    ['a member does not view a private artifact not shared with them', user('gus'), 'can_view', 'artifact:deck', false],
    ['an artifact manager manages an artifact they view', user('gus'), 'can_manage', 'artifact:report', true],
    ['an artifact manager does not manage a private artifact they cannot view', user('gus'), 'can_manage', 'artifact:deck', false],
    ['an account admin is an artifact manager', user('ada'), 'can_manage', 'artifact:report', true],
    ['an unknown permission denies', user('ada'), 'can_fly', 'agent:w/sales', false],
    ['an unknown type denies', user('ada'), 'can_edit', 'spaceship:x', false],
  ];
  for (const [name, subject, relation, object, expected] of cases) {
    test(name, async () => expect(await allowed(subject, relation, object)).toBe(expected));
  }

  test('a secret audience: no row or a project row is every member; a narrowed one names people, groups or agents', () => {
    const can = (tuples: string[], subject: SubjectRef) =>
      checkSync(MODEL, memoryStore(tuples.map(parseTuple)), { object: { type: 'secret', id: 'w/KEY' }, relation: 'can_use', subject }).allowed;
    const members: SubjectRef = { type: 'workspace', id: 'w', relation: 'member' };
    expect(can(['secret:w/KEY#user@workspace:w#member'], members)).toBe(true);
    expect(can(['secret:w/KEY#user@user:mia'], members)).toBe(false);
    expect(can(['secret:w/KEY#user@group:eng#member', 'group:eng#member@user:gus'], user('gus'))).toBe(true);
    expect(can(['secret:w/KEY#user@agent:w/worker'], agent('worker'))).toBe(true);
    expect(can(['secret:w/KEY#user@agent:w/worker'], user('mia'))).toBe(false);
  });

  test('a tuple whose subject type the model does not allow grants nothing', async () => {
    const bad = memoryStore([parseTuple('bot:w/b#owner@agent:w/worker')]);
    expect((await check(MODEL, bad, { object: { type: 'bot', id: 'w/b' }, relation: 'can_edit', subject: agent('worker') })).allowed).toBe(false);
  });

  test('a cycle in the data denies instead of looping', async () => {
    const loop = memoryStore(['folder:a#parent@folder:b', 'folder:b#parent@folder:a'].map(parseTuple));
    expect((await check(MODEL, loop, { object: { type: 'folder', id: 'a' }, relation: 'can_view', subject: user('x') })).allowed).toBe(false);
  });

  test('the path names every tuple that granted it, outermost first', async () => {
    const result = await check(MODEL, store, { object: { type: 'agent', id: 'w/sales' }, relation: 'can_use', subject: user('gus') });
    expect(result.path.map((t) => `${t.object.type}:${t.object.id}#${t.relation}`)).toEqual([
      'agent:w/sales#user',
      'workspace:w#member',
      'group:eng#member',
    ]);
  });

  test('every can_* permission of every type resolves to a defined relation', () => {
    for (const [type, relations] of Object.entries(MODEL)) {
      const visit = (r: (typeof relations)[string]): void => {
        if (r.kind === 'computed') expect(relations[r.relation], `${type}.${r.relation}`).toBeDefined();
        if (r.kind === 'fromParent') expect(relations[r.tupleset], `${type}.${r.tupleset}`).toBeDefined();
        if (r.kind === 'union' || r.kind === 'intersection') r.children.forEach(visit);
      };
      Object.values(relations).forEach(visit);
    }
  });

  test('checkSync answers what check answers, with the same path', async () => {
    for (const [, subject, relation, object] of cases) {
      const [type, id] = object.split(/:(.*)/s) as [string, string];
      const query = { object: { type, id }, relation, subject };
      expect(checkSync(MODEL, store, query)).toEqual(await check(MODEL, store, query));
    }
    const loop = memoryStore(['folder:a#parent@folder:b', 'folder:b#parent@folder:a'].map(parseTuple));
    expect(checkSync(MODEL, loop, { object: { type: 'folder', id: 'a' }, relation: 'can_view', subject: user('x') }).allowed).toBe(false);
  });
});

describe('channels', () => {
  const channels = memoryStore(
    [
      'channel:w/general#workspace@workspace:w',
      'channel:w/general#viewer@workspace:w#member',
      'channel:w/general#viewer@workspace:w#agent',
      'channel:w/deals#workspace@workspace:w',
      'channel:w/deals#member@user:mia',
      'channel:w/deals#member@agent:w/sales',
      'workspace:w#account@account:acme',
      'account:acme#admin@user:ada',
      'workspace:w#member@user:mia',
      'workspace:w#member@user:gus',
      'workspace:w#agent@agent:w/sales',
      'workspace:w#agent@agent:w/worker',
    ].map(parseTuple),
  );
  const cases: Array<[string, SubjectRef, string, string, boolean]> = [
    ['a workspace member views a public channel', user('gus'), 'can_view', 'channel:w/general', true],
    ['an agent of the workspace views a public channel', agent('worker'), 'can_view', 'channel:w/general', true],
    ['a member of a private channel views it and posts in it', user('mia'), 'can_post', 'channel:w/deals', true],
    ['a workspace member outside a private channel does not view it', user('gus'), 'can_view', 'channel:w/deals', false],
    ['an agent in a private channel views it', agent('sales'), 'can_view', 'channel:w/deals', true],
    ['an agent outside a private channel does not view it', agent('worker'), 'can_view', 'channel:w/deals', false],
    ['a workspace admin manages a private channel', user('ada'), 'can_manage', 'channel:w/deals', true],
    ['… but does not view it without membership', user('ada'), 'can_view', 'channel:w/deals', false],
  ];
  for (const [name, subject, relation, object, expected] of cases) {
    test(name, () => {
      const [, id] = object.split(/:(.*)/s) as [string, string];
      expect(checkSync(MODEL, channels, { object: { type: 'channel', id }, relation, subject }).allowed).toBe(expected);
    });
  }
});

describe('the session type', () => {
  const SESSION = [
    'session:s#workspace@workspace:w',
    'session:s#owner@user:mia',
    'session:s#token_owner@session:s',
    'session:s#in_channel_view@user:gus',
    'session:s#in_channel_view@user:mia',
    'session:s#in_channel_view@session:s',
    'session:t#workspace@workspace:w',
    'session:t#viewer@workspace:w#member',
    'session:t#trigger_run_of@workspace:w',
    'session:t#unowned_in@workspace:w',
    'session:t#overseer@user:olga',
    'workspace:w#session_manager@user:mia',
  ].map(parseTuple);
  const index = memoryStore([...TUPLES, ...SESSION]);
  const may = (subject: SubjectRef, relation: string, id: string) => checkSync(MODEL, index, { object: { type: 'session', id }, relation, subject }).allowed;

  test('can_view is an intersection: the channel view and a reason to open it', () => {
    expect(may(user('mia'), 'can_view', 's')).toBe(true);
    expect(may(user('gus'), 'can_view', 's')).toBe(false);
    expect(may({ type: 'session', id: 's' }, 'can_view', 's')).toBe(true);
    expect(may(user('gus'), 'can_view', 't')).toBe(false);
  });

  test('an overseer opens a session whatever the channel', () => {
    expect(may(user('olga'), 'can_view', 't')).toBe(true);
  });

  test('a session manager manages every session and shares only the ones no person owns', () => {
    expect(may(user('mia'), 'can_manage', 't')).toBe(true);
    expect(may(user('mia'), 'can_share', 't')).toBe(true);
    expect(may(user('ada'), 'can_share', 's')).toBe(false);
    expect(may(user('ada'), 'can_manage', 's')).toBe(true);
  });

  test('the intersection path names the tuples of every child', () => {
    const r = checkSync(MODEL, index, { object: { type: 'session', id: 's' }, relation: 'can_view', subject: user('mia') });
    expect(r.path.map((t) => `${t.object.type}:${t.object.id}#${t.relation}`)).toEqual(['session:s#in_channel_view', 'session:s#owner']);
  });
});

describe('authorize', () => {
  const deps = { model: MODEL, store };
  const sales = { type: 'agent', id: 'w/sales' };

  test('a relation allows, and the reason names the path', async () => {
    const r = await authorize(deps, { subject: user('mia'), permission: 'can_edit', resource: sales });
    expect(r.decision).toBe('allow');
    expect(r.reason).toContain('agent:w/sales#owner@user:mia');
  });

  test('no relation denies', async () => {
    const r = await authorize(deps, { subject: agent('worker'), permission: 'can_edit', resource: sales });
    expect(r.decision).toBe('deny');
  });

  test('delegation: the agent may, the person it acts for may not → ask, approved by those who manage the resource', async () => {
    const withGrant = { model: MODEL, store: memoryStore([...TUPLES, parseTuple('agent:w/sales#editor@agent:w/worker')]) };
    const r = await authorize(withGrant, { subject: agent('worker'), onBehalfOf: user('gus'), permission: 'can_edit', resource: sales });
    expect(r.decision).toBe('ask');
    expect(r.approvers).toEqual({ resource: sales, permission: 'can_manage' });
    const forOwner = await authorize(withGrant, { subject: agent('worker'), onBehalfOf: user('mia'), permission: 'can_edit', resource: sales });
    expect(forOwner.decision).toBe('allow');
  });

  test('delegation never widens: the person may, the agent may not → deny', async () => {
    const r = await authorize(deps, { subject: agent('worker'), onBehalfOf: user('ada'), permission: 'can_edit', resource: sales });
    expect(r.decision).toBe('deny');
  });

  test('a platform deny stops before the relations; a platform ask holds an allowed call', async () => {
    const peopleOnly: Policy = { name: 'people-only', decide: (i) => (i.subject.type === 'agent' && i.context?.operation === 'workspace.delete' ? 'deny' : undefined) };
    const grants: Policy = { name: 'grant-change', decide: (i) => (i.subject.type === 'agent' && i.context?.operation === 'access.grant' ? 'ask' : undefined) };
    const denied = await authorize({ ...deps, platformPolicies: [peopleOnly] }, { subject: agent('worker'), permission: 'can_edit', resource: { type: 'agent', id: 'w/worker' }, context: { operation: 'workspace.delete' } });
    expect(denied.decision).toBe('deny');
    expect(denied.steps.map((s) => s.step)).toEqual(['policy']);
    const held = await authorize({ ...deps, platformPolicies: [grants] }, { subject: agent('worker'), permission: 'can_edit', resource: { type: 'agent', id: 'w/worker' }, context: { operation: 'access.grant' } });
    expect(held.decision).toBe('ask');
  });

  test('a workspace policy only tightens: it cannot allow what the relations deny', async () => {
    const loose: Policy = { name: 'loose', decide: () => undefined };
    const r = await authorize({ ...deps, workspacePolicies: [loose] }, { subject: agent('worker'), permission: 'can_edit', resource: sales });
    expect(r.decision).toBe('deny');
  });

  test('explain prints the decision and every step', async () => {
    const r = await authorize(deps, { subject: user('gus'), permission: 'can_use', resource: sales });
    expect(explain(r)[0]).toStartWith('allow: user:gus has can_use on agent:w/sales');
    expect(explain(r)[1]).toContain('relation user:gus: allow (agent:w/sales#user@workspace:w#member');
  });
});

describe('bot', () => {
  const bot = (live: boolean, extra: string[] = []) =>
    memoryStore(
      [
        'bot:w/b#workspace@workspace:w',
        'bot:w/b#owner@user:olga',
        'bot:w/b#member@user:mia',
        'workspace:w#account@account:acme',
        'account:acme#owner@user:olga',
        'account:acme#admin@user:ada',
        ...(live ? ['bot:w/b#live@bot:w/b'] : []),
        ...extra,
      ].map(parseTuple),
    );
  const can = (store: ReturnType<typeof memoryStore>, subject: SubjectRef, relation: string) =>
    checkSync(MODEL, store, { object: { type: 'bot', id: 'w/b' }, relation, subject }).allowed;

  test('a live Bot: its owner and its members use it; a workspace admin edits it but does not use it', () => {
    expect(can(bot(true), user('olga'), 'can_use')).toBe(true);
    expect(can(bot(true), user('mia'), 'can_use')).toBe(true);
    expect(can(bot(true), user('ada'), 'can_use')).toBe(false);
    expect(can(bot(true), user('ada'), 'can_edit')).toBe(true);
    expect(can(bot(true), user('mia'), 'can_edit')).toBe(false);
  });

  test('a workspace Bot: every workspace member uses it', () => {
    const store = bot(true, ['bot:w/b#member@workspace:w#member', 'workspace:w#member@user:gus']);
    expect(can(store, user('gus'), 'can_use')).toBe(true);
  });

  test('an archived Bot: nobody uses it, its owner and admins still edit it', () => {
    expect(can(bot(false), user('olga'), 'can_use')).toBe(false);
    expect(can(bot(false), user('mia'), 'can_use')).toBe(false);
    expect(can(bot(false), user('olga'), 'can_edit')).toBe(true);
    expect(can(bot(false), user('ada'), 'can_edit')).toBe(true);
  });
});

describe('unionStore', () => {
  test('a check sees the tuples of every source', async () => {
    const { unionStore } = await import('./index');
    const a = memoryStore([parseTuple('agent:w/sales#editor@agent:w/worker')]);
    const b = memoryStore([parseTuple('agent:w/sales#owner@user:mia')]);
    const both = unionStore(a, b);
    expect((await check(MODEL, both, { object: { type: 'agent', id: 'w/sales' }, relation: 'can_edit', subject: agent('worker') })).allowed).toBe(true);
    expect((await check(MODEL, both, { object: { type: 'agent', id: 'w/sales' }, relation: 'can_manage', subject: user('mia') })).allowed).toBe(true);
  });
});
