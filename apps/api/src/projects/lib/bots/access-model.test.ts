import { describe, expect, test } from 'bun:test';
import { botAccess, botVisible, type BotMemberGrant } from './access';

/**
 * Equivalence table for the Bot rules on the access model. Each row is one
 * case the rules distinguish: who calls (the fixture), the Bot's visibility
 * and archive state, whether the caller is a workspace admin, and whether the
 * credential is session-bound. The outcomes were recorded from the rules
 * before they moved onto the model: `u` use, `c` configure, `s` share,
 * `v` visible, `-` denied.
 */

const FIXTURES: Record<string, { userId: string; groupIds: string[]; members: BotMemberGrant[] }> = {
  owner: { userId: 'o', groupIds: [], members: [] },
  'owner with a grant': { userId: 'o', groupIds: [], members: [{ principalType: 'member', principalId: 'o' }] },
  'member grant': { userId: 'm', groupIds: [], members: [{ principalType: 'member', principalId: 'm' }] },
  'group grant': { userId: 'u', groupIds: ['g'], members: [{ principalType: 'group', principalId: 'g' }] },
  'grants for others': {
    userId: 'x',
    groupIds: ['h'],
    members: [
      { principalType: 'member', principalId: 'm' },
      { principalType: 'group', principalId: 'g' },
    ],
  },
  // A member grant never matches a group id, and a group grant never matches a user id.
  'user id equals a group grant': { userId: 'g', groupIds: [], members: [{ principalType: 'group', principalId: 'g' }] },
  'group id equals a member grant': { userId: 'u', groupIds: ['m'], members: [{ principalType: 'member', principalId: 'm' }] },
  'no grants': { userId: 'x', groupIds: [], members: [] },
};

const LIVE = false;
const ARCHIVED = true;
const PERSON = false;
const ADMIN = true;
const DIRECT = false;
const BOUND = true;

type Row = [fixture: string, visibility: 'private' | 'workspace', archived: boolean, isAdmin: boolean, sessionBound: boolean, outcome: string];

const TABLE: Row[] = [
  ['owner', 'private', LIVE, PERSON, DIRECT, 'ucsv'],
  ['owner', 'private', LIVE, PERSON, BOUND, 'u--v'],
  ['owner', 'private', LIVE, ADMIN, DIRECT, 'ucsv'],
  ['owner', 'private', LIVE, ADMIN, BOUND, 'u--v'],
  ['owner', 'private', ARCHIVED, PERSON, DIRECT, '-csv'],
  ['owner', 'private', ARCHIVED, PERSON, BOUND, '----'],
  ['owner', 'private', ARCHIVED, ADMIN, DIRECT, '-csv'],
  ['owner', 'private', ARCHIVED, ADMIN, BOUND, '----'],
  ['owner', 'workspace', LIVE, PERSON, DIRECT, 'ucsv'],
  ['owner', 'workspace', LIVE, PERSON, BOUND, 'u--v'],
  ['owner', 'workspace', LIVE, ADMIN, DIRECT, 'ucsv'],
  ['owner', 'workspace', LIVE, ADMIN, BOUND, 'u--v'],
  ['owner', 'workspace', ARCHIVED, PERSON, DIRECT, '-csv'],
  ['owner', 'workspace', ARCHIVED, PERSON, BOUND, '----'],
  ['owner', 'workspace', ARCHIVED, ADMIN, DIRECT, '-csv'],
  ['owner', 'workspace', ARCHIVED, ADMIN, BOUND, '----'],
  ['owner with a grant', 'private', LIVE, PERSON, DIRECT, 'ucsv'],
  ['owner with a grant', 'private', LIVE, PERSON, BOUND, 'u--v'],
  ['owner with a grant', 'private', LIVE, ADMIN, DIRECT, 'ucsv'],
  ['owner with a grant', 'private', LIVE, ADMIN, BOUND, 'u--v'],
  ['owner with a grant', 'private', ARCHIVED, PERSON, DIRECT, '-csv'],
  ['owner with a grant', 'private', ARCHIVED, PERSON, BOUND, '----'],
  ['owner with a grant', 'private', ARCHIVED, ADMIN, DIRECT, '-csv'],
  ['owner with a grant', 'private', ARCHIVED, ADMIN, BOUND, '----'],
  ['owner with a grant', 'workspace', LIVE, PERSON, DIRECT, 'ucsv'],
  ['owner with a grant', 'workspace', LIVE, PERSON, BOUND, 'u--v'],
  ['owner with a grant', 'workspace', LIVE, ADMIN, DIRECT, 'ucsv'],
  ['owner with a grant', 'workspace', LIVE, ADMIN, BOUND, 'u--v'],
  ['owner with a grant', 'workspace', ARCHIVED, PERSON, DIRECT, '-csv'],
  ['owner with a grant', 'workspace', ARCHIVED, PERSON, BOUND, '----'],
  ['owner with a grant', 'workspace', ARCHIVED, ADMIN, DIRECT, '-csv'],
  ['owner with a grant', 'workspace', ARCHIVED, ADMIN, BOUND, '----'],
  ['member grant', 'private', LIVE, PERSON, DIRECT, 'u--v'],
  ['member grant', 'private', LIVE, PERSON, BOUND, 'u--v'],
  ['member grant', 'private', LIVE, ADMIN, DIRECT, 'ucsv'],
  ['member grant', 'private', LIVE, ADMIN, BOUND, 'u--v'],
  ['member grant', 'private', ARCHIVED, PERSON, DIRECT, '----'],
  ['member grant', 'private', ARCHIVED, PERSON, BOUND, '----'],
  ['member grant', 'private', ARCHIVED, ADMIN, DIRECT, '-csv'],
  ['member grant', 'private', ARCHIVED, ADMIN, BOUND, '----'],
  ['member grant', 'workspace', LIVE, PERSON, DIRECT, 'u--v'],
  ['member grant', 'workspace', LIVE, PERSON, BOUND, 'u--v'],
  ['member grant', 'workspace', LIVE, ADMIN, DIRECT, 'ucsv'],
  ['member grant', 'workspace', LIVE, ADMIN, BOUND, 'u--v'],
  ['member grant', 'workspace', ARCHIVED, PERSON, DIRECT, '----'],
  ['member grant', 'workspace', ARCHIVED, PERSON, BOUND, '----'],
  ['member grant', 'workspace', ARCHIVED, ADMIN, DIRECT, '-csv'],
  ['member grant', 'workspace', ARCHIVED, ADMIN, BOUND, '----'],
  ['group grant', 'private', LIVE, PERSON, DIRECT, 'u--v'],
  ['group grant', 'private', LIVE, PERSON, BOUND, 'u--v'],
  ['group grant', 'private', LIVE, ADMIN, DIRECT, 'ucsv'],
  ['group grant', 'private', LIVE, ADMIN, BOUND, 'u--v'],
  ['group grant', 'private', ARCHIVED, PERSON, DIRECT, '----'],
  ['group grant', 'private', ARCHIVED, PERSON, BOUND, '----'],
  ['group grant', 'private', ARCHIVED, ADMIN, DIRECT, '-csv'],
  ['group grant', 'private', ARCHIVED, ADMIN, BOUND, '----'],
  ['group grant', 'workspace', LIVE, PERSON, DIRECT, 'u--v'],
  ['group grant', 'workspace', LIVE, PERSON, BOUND, 'u--v'],
  ['group grant', 'workspace', LIVE, ADMIN, DIRECT, 'ucsv'],
  ['group grant', 'workspace', LIVE, ADMIN, BOUND, 'u--v'],
  ['group grant', 'workspace', ARCHIVED, PERSON, DIRECT, '----'],
  ['group grant', 'workspace', ARCHIVED, PERSON, BOUND, '----'],
  ['group grant', 'workspace', ARCHIVED, ADMIN, DIRECT, '-csv'],
  ['group grant', 'workspace', ARCHIVED, ADMIN, BOUND, '----'],
  ['grants for others', 'private', LIVE, PERSON, DIRECT, '----'],
  ['grants for others', 'private', LIVE, PERSON, BOUND, '----'],
  ['grants for others', 'private', LIVE, ADMIN, DIRECT, '-csv'],
  ['grants for others', 'private', LIVE, ADMIN, BOUND, '----'],
  ['grants for others', 'private', ARCHIVED, PERSON, DIRECT, '----'],
  ['grants for others', 'private', ARCHIVED, PERSON, BOUND, '----'],
  ['grants for others', 'private', ARCHIVED, ADMIN, DIRECT, '-csv'],
  ['grants for others', 'private', ARCHIVED, ADMIN, BOUND, '----'],
  ['grants for others', 'workspace', LIVE, PERSON, DIRECT, 'u--v'],
  ['grants for others', 'workspace', LIVE, PERSON, BOUND, 'u--v'],
  ['grants for others', 'workspace', LIVE, ADMIN, DIRECT, 'ucsv'],
  ['grants for others', 'workspace', LIVE, ADMIN, BOUND, 'u--v'],
  ['grants for others', 'workspace', ARCHIVED, PERSON, DIRECT, '----'],
  ['grants for others', 'workspace', ARCHIVED, PERSON, BOUND, '----'],
  ['grants for others', 'workspace', ARCHIVED, ADMIN, DIRECT, '-csv'],
  ['grants for others', 'workspace', ARCHIVED, ADMIN, BOUND, '----'],
  ['user id equals a group grant', 'private', LIVE, PERSON, DIRECT, '----'],
  ['user id equals a group grant', 'private', LIVE, PERSON, BOUND, '----'],
  ['user id equals a group grant', 'private', LIVE, ADMIN, DIRECT, '-csv'],
  ['user id equals a group grant', 'private', LIVE, ADMIN, BOUND, '----'],
  ['user id equals a group grant', 'private', ARCHIVED, PERSON, DIRECT, '----'],
  ['user id equals a group grant', 'private', ARCHIVED, PERSON, BOUND, '----'],
  ['user id equals a group grant', 'private', ARCHIVED, ADMIN, DIRECT, '-csv'],
  ['user id equals a group grant', 'private', ARCHIVED, ADMIN, BOUND, '----'],
  ['user id equals a group grant', 'workspace', LIVE, PERSON, DIRECT, 'u--v'],
  ['user id equals a group grant', 'workspace', LIVE, PERSON, BOUND, 'u--v'],
  ['user id equals a group grant', 'workspace', LIVE, ADMIN, DIRECT, 'ucsv'],
  ['user id equals a group grant', 'workspace', LIVE, ADMIN, BOUND, 'u--v'],
  ['user id equals a group grant', 'workspace', ARCHIVED, PERSON, DIRECT, '----'],
  ['user id equals a group grant', 'workspace', ARCHIVED, PERSON, BOUND, '----'],
  ['user id equals a group grant', 'workspace', ARCHIVED, ADMIN, DIRECT, '-csv'],
  ['user id equals a group grant', 'workspace', ARCHIVED, ADMIN, BOUND, '----'],
  ['group id equals a member grant', 'private', LIVE, PERSON, DIRECT, '----'],
  ['group id equals a member grant', 'private', LIVE, PERSON, BOUND, '----'],
  ['group id equals a member grant', 'private', LIVE, ADMIN, DIRECT, '-csv'],
  ['group id equals a member grant', 'private', LIVE, ADMIN, BOUND, '----'],
  ['group id equals a member grant', 'private', ARCHIVED, PERSON, DIRECT, '----'],
  ['group id equals a member grant', 'private', ARCHIVED, PERSON, BOUND, '----'],
  ['group id equals a member grant', 'private', ARCHIVED, ADMIN, DIRECT, '-csv'],
  ['group id equals a member grant', 'private', ARCHIVED, ADMIN, BOUND, '----'],
  ['group id equals a member grant', 'workspace', LIVE, PERSON, DIRECT, 'u--v'],
  ['group id equals a member grant', 'workspace', LIVE, PERSON, BOUND, 'u--v'],
  ['group id equals a member grant', 'workspace', LIVE, ADMIN, DIRECT, 'ucsv'],
  ['group id equals a member grant', 'workspace', LIVE, ADMIN, BOUND, 'u--v'],
  ['group id equals a member grant', 'workspace', ARCHIVED, PERSON, DIRECT, '----'],
  ['group id equals a member grant', 'workspace', ARCHIVED, PERSON, BOUND, '----'],
  ['group id equals a member grant', 'workspace', ARCHIVED, ADMIN, DIRECT, '-csv'],
  ['group id equals a member grant', 'workspace', ARCHIVED, ADMIN, BOUND, '----'],
  ['no grants', 'private', LIVE, PERSON, DIRECT, '----'],
  ['no grants', 'private', LIVE, PERSON, BOUND, '----'],
  ['no grants', 'private', LIVE, ADMIN, DIRECT, '-csv'],
  ['no grants', 'private', LIVE, ADMIN, BOUND, '----'],
  ['no grants', 'private', ARCHIVED, PERSON, DIRECT, '----'],
  ['no grants', 'private', ARCHIVED, PERSON, BOUND, '----'],
  ['no grants', 'private', ARCHIVED, ADMIN, DIRECT, '-csv'],
  ['no grants', 'private', ARCHIVED, ADMIN, BOUND, '----'],
  ['no grants', 'workspace', LIVE, PERSON, DIRECT, 'u--v'],
  ['no grants', 'workspace', LIVE, PERSON, BOUND, 'u--v'],
  ['no grants', 'workspace', LIVE, ADMIN, DIRECT, 'ucsv'],
  ['no grants', 'workspace', LIVE, ADMIN, BOUND, 'u--v'],
  ['no grants', 'workspace', ARCHIVED, PERSON, DIRECT, '----'],
  ['no grants', 'workspace', ARCHIVED, PERSON, BOUND, '----'],
  ['no grants', 'workspace', ARCHIVED, ADMIN, DIRECT, '-csv'],
  ['no grants', 'workspace', ARCHIVED, ADMIN, BOUND, '----'],
];

describe('Bot access on the access model equals the recorded rules', () => {
  test('the table has one row per fixture and state', () => {
    expect(TABLE.length).toBe(Object.keys(FIXTURES).length * 2 * 2 * 2 * 2);
    expect(new Set(TABLE.map((row) => row.slice(0, 5).join('|'))).size).toBe(TABLE.length);
  });

  test.each(TABLE)('%s, %s, archived %p, admin %p, session-bound %p → %s', (fixture, visibility, archived, isAdmin, sessionBound, outcome) => {
    const f = FIXTURES[fixture]!;
    const bot = { ownerUserId: 'o', visibility, archivedAt: archived ? new Date('2026-12-02T00:00:00Z') : null };
    const actor = { userId: f.userId, isAdmin, groupIds: f.groupIds, sessionBound };
    const access = botAccess(bot, actor, f.members);
    const visible = botVisible(bot, actor, f.members);
    const got = `${access.use ? 'u' : '-'}${access.configure ? 'c' : '-'}${access.share ? 's' : '-'}${visible ? 'v' : '-'}`;
    expect(got).toBe(outcome);
  });
});
