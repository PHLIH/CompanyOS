/**
 * `canSeeGroup`, `canManageGroup`, `ownerSeesGroup` and
 * `groupIdsSeenWithoutOversight` decide what the rules before the access
 * model decided, for every combination of the facts those rules read.
 */
import { describe, expect, test } from 'bun:test';
import { canManageGroup, canSeeGroup, groupIdsSeenWithoutOversight, ownerSeesGroup, type GroupViewer } from './session-group-access';

type Row = { visibility: string; createdBy: string | null };

/** The rules before the access model (shared/session-group-access.ts until 2026-12-04), kept as the reference. */
const reference = {
  see: (row: Row, memberIds: readonly string[], viewer: GroupViewer) =>
    row.visibility === 'project' || viewer.oversight || row.createdBy === viewer.userId || memberIds.includes(viewer.userId),
  manage: (row: Row, viewer: GroupViewer) => row.createdBy === viewer.userId || viewer.oversight,
  // `sharedGroupIdsFor`'s SQL filter.
  shared: (g: { visibility: string; creator: boolean; member: boolean }) => g.visibility === 'project' || g.creator || g.member,
};

const ME = '00000000-0000-4000-8000-0000000000b1';
const SOMEONE = '00000000-0000-4000-8000-0000000000b2';

const rows: Row[] = [];
for (const visibility of ['project', 'private', 'unknown']) {
  for (const createdBy of [ME, SOMEONE, null]) rows.push({ visibility, createdBy });
}
const memberLists: Array<[string, string[]]> = [
  ['no members', []],
  ['me a member', [ME]],
  ['someone else a member', [SOMEONE]],
  ['both members', [SOMEONE, ME]],
];
const who = (id: string | null) => (id === ME ? 'me' : id === SOMEONE ? 'someone' : 'nobody');

describe('canSeeGroup and canManageGroup decide what the reference rules decide', () => {
  for (const row of rows) {
    for (const [members, memberIds] of memberLists) {
      for (const oversight of [false, true]) {
        const viewer: GroupViewer = { userId: ME, oversight };
        test(`${row.visibility} group created by ${who(row.createdBy)}, ${members}, oversight ${oversight}`, () => {
          expect(canSeeGroup(row, memberIds, viewer)).toBe(reference.see(row, memberIds, viewer));
          expect(canManageGroup(row, viewer)).toBe(reference.manage(row, viewer));
        });
      }
    }
  }

  test('the cases cover both answers', () => {
    const seen = rows.flatMap((row) => memberLists.flatMap(([, ids]) => [false, true].map((oversight) => reference.see(row, ids, { userId: ME, oversight }))));
    expect(seen).toContain(true);
    expect(seen).toContain(false);
  });
});

describe('ownerSeesGroup decides what the reference decides, and asks oversight only when membership does not decide', () => {
  for (const row of rows) {
    for (const ownerId of [ME, null]) {
      for (const ownerIsMember of [false, true]) {
        for (const oversight of [false, true]) {
          test(`${row.visibility} group created by ${who(row.createdBy)}, owner ${who(ownerId)}, member ${ownerIsMember}, oversight ${oversight}`, async () => {
            let asked = 0;
            const ask = async () => {
              asked += 1;
              return oversight;
            };
            const members = ownerId && ownerIsMember ? [ownerId] : [];
            const withoutOversight = !ownerId || reference.see(row, members, { userId: ownerId, oversight: false });
            const expected = withoutOversight || reference.see(row, members, { userId: ownerId!, oversight });
            expect(await ownerSeesGroup(row, ownerId, ownerIsMember, ask)).toBe(expected);
            expect(asked).toBe(withoutOversight ? 0 : 1);
          });
        }
      }
    }
  }
});

describe('groupIdsSeenWithoutOversight keeps the groups the SQL filter of sharedGroupIdsFor kept', () => {
  const groups = ['project', 'private', 'unknown'].flatMap((visibility, v) =>
    [false, true].flatMap((creator, c) =>
      [false, true].map((member, m) => ({ groupId: `00000000-0000-4000-8000-0000000001${v}${c}${m}`, visibility, creator, member })),
    ),
  );

  test('every combination of visibility, creator and member', () => {
    expect(groups.length).toBe(12);
    const expected = new Set(groups.filter(reference.shared).map((g) => g.groupId));
    expect(groupIdsSeenWithoutOversight(groups)).toEqual(expected);
    expect(expected.size).toBe(10);
  });

  test('each group alone', () => {
    for (const g of groups) expect(groupIdsSeenWithoutOversight([g]).has(g.groupId)).toBe(reference.shared(g));
  });

  test('no groups, none seen', () => expect(groupIdsSeenWithoutOversight([]).size).toBe(0));
});
