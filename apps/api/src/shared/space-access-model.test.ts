/**
 * `canSeeSpace` and `hiddenAmong` decide what the rule before the access
 * model decided, for every combination of the facts that rule read.
 */
import { describe, expect, test } from 'bun:test';
import { canSeeSpace, hiddenAmong, type SpaceAccess } from './space-access';

type Facts = Parameters<typeof canSeeSpace>[0];

/** The rule before the access model (shared/space-access.ts until 2026-12-04), kept as the reference. */
function reference(space: Facts, access: SpaceAccess): boolean {
  if (space.visibility !== 'private' || space.kind !== 'channel' || space.isDefault) return true;
  if (access.bound !== null) {
    return access.boundSpaceId === space.spaceId && (access.boundAutomation || access.memberOf.has(space.spaceId));
  }
  return access.memberOf.has(space.spaceId);
}

const THIS = '00000000-0000-4000-8000-0000000000a1';
const OTHER = '00000000-0000-4000-8000-0000000000a2';

const spaces: Facts[] = [];
for (const kind of ['channel', 'dm'] as const) {
  for (const visibility of ['public', 'private'] as const) {
    for (const isDefault of [false, true]) spaces.push({ spaceId: THIS, kind, visibility, isDefault });
  }
}

const accesses: Array<[string, SpaceAccess]> = [];
for (const memberOf of [[], [THIS], [OTHER], [THIS, OTHER]]) {
  const label = `member of [${memberOf.map((id) => (id === THIS ? 'this' : 'other')).join(',')}]`;
  accesses.push([`person, ${label}`, { userId: 'u', bound: null, boundSpaceId: null, boundAutomation: false, memberOf: new Set(memberOf) }]);
  for (const boundSpaceId of [null, THIS, OTHER]) {
    for (const boundAutomation of [false, true]) {
      const where = boundSpaceId === null ? 'no channel' : boundSpaceId === THIS ? 'this channel' : 'other channel';
      accesses.push([
        `token of a ${boundAutomation ? 'trigger run' : 'person'} thread in ${where}, launcher ${label}`,
        { userId: 'u', bound: 'session-1', boundSpaceId, boundAutomation, memberOf: new Set(memberOf) },
      ]);
    }
  }
}

describe('canSeeSpace decides what the reference rule decides', () => {
  for (const space of spaces) {
    for (const [name, access] of accesses) {
      const label = `${space.visibility} ${space.kind}${space.isDefault ? ' (default)' : ''}, ${name}`;
      test(label, () => expect(canSeeSpace(space, access)).toBe(reference(space, access)));
    }
  }

  test('the cases cover both answers', () => {
    const answers = spaces.flatMap((space) => accesses.map(([, access]) => reference(space, access)));
    expect(answers.length).toBe(8 * 28);
    expect(answers).toContain(true);
    expect(answers).toContain(false);
  });
});

describe('hiddenAmong decides each space as canSeeSpace does', () => {
  const list: Facts[] = [
    { spaceId: THIS, kind: 'channel', visibility: 'private', isDefault: false },
    { spaceId: OTHER, kind: 'channel', visibility: 'private', isDefault: false },
    { spaceId: '00000000-0000-4000-8000-0000000000a3', kind: 'channel', visibility: 'public', isDefault: false },
    { spaceId: '00000000-0000-4000-8000-0000000000a4', kind: 'channel', visibility: 'private', isDefault: true },
    { spaceId: '00000000-0000-4000-8000-0000000000a5', kind: 'dm', visibility: 'private', isDefault: false },
  ];
  for (const [name, access] of accesses) {
    test(name, () => {
      const expected = new Set(list.filter((space) => !reference(space, access)).map((space) => space.spaceId));
      expect(hiddenAmong(list, access)).toEqual(expected);
    });
  }

  test('an empty list hides nothing', () => expect(hiddenAmong([], accesses[0]![1]).size).toBe(0));
});
