/**
 * The App deciders give the same answers through the access model (the `app`
 * type in packages/access) as the hand-written rules they replace.
 *
 * Each row is one case the old rules told apart, with the old answers. A person
 * who is not a member of the project never reaches these deciders:
 * `appAccessibleToUser` refuses them on `project.read` first. An agent session
 * is decided by `agentAppAccessDecision` (agent-gate.test.ts).
 */
import { describe, expect, test } from 'bun:test';
import { appAccessDecision, appOpenableToSubject, appVisibleToSubject, type AppAccessMode } from './access';

const OWNER = 'user-owner@example.test';
const GRANTED_USER = 'user-granted@example.test';
const GROUP = 'group-granted';
const OTHER_GROUP = 'group-other';

/** A restricted allow-list: one member, one group. Other modes must ignore it. */
const GRANTS = [
  { principalType: 'member' as const, principalId: GRANTED_USER },
  { principalType: 'group' as const, principalId: GROUP },
];

const WHO = {
  owner: { subject: { userId: OWNER, groupIds: [OTHER_GROUP] }, isProjectManager: false },
  'granted user': { subject: { userId: GRANTED_USER, groupIds: [] }, isProjectManager: false },
  'granted group': { subject: { userId: 'user-in-group@example.test', groupIds: [OTHER_GROUP, GROUP] }, isProjectManager: false },
  member: { subject: { userId: 'user-member@example.test', groupIds: [OTHER_GROUP] }, isProjectManager: false },
  manager: { subject: { userId: 'user-manager@example.test', groupIds: [] }, isProjectManager: true },
  'manager and owner': { subject: { userId: OWNER, groupIds: [] }, isProjectManager: true },
} as const;

type Who = keyof typeof WHO;
/** mode, who, does the App record an owner, then the old answers: access decision, visible, openable. */
type Row = [AppAccessMode, Who, boolean, boolean, boolean, boolean];

const T = true;
const F = false;
const ROWS: Row[] = [
  ['private', 'owner', T, T, T, T],
  ['private', 'granted user', T, F, F, F],
  ['private', 'granted group', T, F, F, F],
  ['private', 'member', T, F, F, F],
  ['private', 'manager', T, F, T, T],
  ['private', 'manager and owner', T, T, T, T],
  ['private', 'member', F, F, F, F],
  ['private', 'manager', F, F, T, T],

  ['project', 'owner', T, T, T, T],
  ['project', 'granted user', T, T, T, T],
  ['project', 'granted group', T, T, T, T],
  ['project', 'member', T, T, T, T],
  ['project', 'manager', T, T, T, T],
  ['project', 'member', F, T, T, T],

  ['restricted', 'owner', T, T, T, T],
  ['restricted', 'granted user', T, T, T, T],
  ['restricted', 'granted group', T, T, T, T],
  ['restricted', 'member', T, F, F, F],
  ['restricted', 'manager', T, F, T, T],
  ['restricted', 'manager and owner', T, T, T, T],
  ['restricted', 'granted user', F, T, T, T],
  ['restricted', 'member', F, F, F, F],
  ['restricted', 'manager', F, F, T, T],

  // `public` and `password` are checks at the App gate: the decision answers for the credential, the team always sees the App.
  ['public', 'owner', T, T, T, T],
  ['public', 'member', T, T, T, T],
  ['public', 'manager', T, T, T, T],
  ['public', 'member', F, T, T, T],
  ['password', 'owner', T, F, T, T],
  ['password', 'granted user', T, F, T, T],
  ['password', 'member', T, F, T, T],
  ['password', 'manager', T, F, T, T],
  ['password', 'member', F, F, T, T],
];

describe('App decisions through the access model equal the old rules', () => {
  for (const [mode, who, hasOwner, access, visible, openable] of ROWS) {
    const { subject, isProjectManager } = WHO[who];
    const input = { mode, ownerId: hasOwner ? OWNER : null, grants: GRANTS, subject: { ...subject, groupIds: [...subject.groupIds] } };
    test(`${mode} / ${who}${hasOwner ? '' : ' / no owner recorded'}`, async () => {
      expect(await appAccessDecision(input)).toBe(access);
      expect(await appVisibleToSubject({ ...input, isProjectManager })).toBe(visible);
      expect(await appOpenableToSubject({ ...input, isProjectManager })).toBe(openable);
    });
  }

  test('a restricted App with an empty allow-list admits only its owner', async () => {
    const base = { mode: 'restricted' as const, ownerId: OWNER, grants: [] };
    expect(await appAccessDecision({ ...base, subject: { userId: OWNER, groupIds: [] } })).toBe(true);
    expect(await appAccessDecision({ ...base, subject: { userId: GRANTED_USER, groupIds: [GROUP] } })).toBe(false);
  });

  test('an unknown mode is closed: only the owner and managers see or open the App', async () => {
    // The one change: the old visibility rule showed an unknown mode to every member, the old open rule refused them.
    // The `apps_access_mode_check` constraint keeps unknown modes out of the table.
    const mode = 'retired-mode' as AppAccessMode;
    const decide = (who: Who) => ({ mode, ownerId: OWNER, grants: GRANTS, ...WHO[who], subject: { ...WHO[who].subject, groupIds: [...WHO[who].subject.groupIds] } });
    for (const who of ['owner', 'manager'] as const) {
      expect(await appVisibleToSubject(decide(who)), who).toBe(true);
      expect(await appOpenableToSubject(decide(who)), who).toBe(true);
    }
    for (const who of ['granted user', 'granted group', 'member'] as const) {
      expect(await appVisibleToSubject(decide(who)), who).toBe(false);
      expect(await appOpenableToSubject(decide(who)), who).toBe(false);
      expect(await appAccessDecision(decide(who)), who).toBe(false);
    }
  });

  test('with no subject only a public App is open', async () => {
    for (const mode of ['private', 'project', 'restricted', 'password'] as const) {
      expect(await appAccessDecision({ mode, ownerId: OWNER, grants: GRANTS, subject: null }), mode).toBe(false);
    }
    expect(await appAccessDecision({ mode: 'public', ownerId: OWNER, grants: GRANTS, subject: null })).toBe(true);
  });
});
