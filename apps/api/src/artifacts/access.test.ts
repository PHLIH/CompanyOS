import { describe, expect, test } from 'bun:test';
import { canManage, canView, type ArtifactRow, type ArtifactVisibility, type Viewer } from './service';

// Every case `canView` and `canManage` distinguish: visibility × who asks ×
// project.artifact.manage × where the artifact lives. The answers are the
// decisions of the code before the access model, kept as the contract.
const PROJECT = '00000000-0000-4000-8000-0000000000a1';
const OWNER = '00000000-0000-4000-8000-000000000001';
const NAMED = '00000000-0000-4000-8000-000000000002';
const OTHER = '00000000-0000-4000-8000-000000000003';
const CHANNEL = '/Channels/00000000-0000-4000-8000-0000000000c1';

type Who = 'owner' | 'owner, also named' | 'named' | 'named twice' | 'other';
type Place = 'outside a channel' | 'in a visible private channel' | 'in a hidden private channel' | 'under /Channels, not private';

const USER: Record<Who, string> = { owner: OWNER, 'owner, also named': OWNER, named: NAMED, 'named twice': NAMED, other: OTHER };
const SHARED: Record<Who, string[]> = { owner: [NAMED], 'owner, also named': [OWNER, NAMED], named: [NAMED], 'named twice': [NAMED, NAMED], other: [NAMED] };

/** [can view, can manage] outside a private channel. */
const OUTSIDE: Record<ArtifactVisibility, Record<Who, { manageAny: [boolean, boolean]; plain: [boolean, boolean] }>> = {
  private: {
    owner: { plain: [true, true], manageAny: [true, true] },
    'owner, also named': { plain: [true, true], manageAny: [true, true] },
    named: { plain: [true, false], manageAny: [true, true] },
    'named twice': { plain: [true, false], manageAny: [true, true] },
    other: { plain: [false, false], manageAny: [false, false] },
  },
  project: {
    owner: { plain: [true, true], manageAny: [true, true] },
    'owner, also named': { plain: [true, true], manageAny: [true, true] },
    named: { plain: [true, false], manageAny: [true, true] },
    'named twice': { plain: [true, false], manageAny: [true, true] },
    other: { plain: [true, false], manageAny: [true, true] },
  },
  public: {
    owner: { plain: [true, true], manageAny: [true, true] },
    'owner, also named': { plain: [true, true], manageAny: [true, true] },
    named: { plain: [true, false], manageAny: [true, true] },
    'named twice': { plain: [true, false], manageAny: [true, true] },
    other: { plain: [true, false], manageAny: [true, true] },
  },
};

const PLACES: Record<Place, { root: string; all: string[]; visible: string[] }> = {
  'outside a channel': { root: '/Team/decks', all: [CHANNEL], visible: [] },
  'in a visible private channel': { root: `${CHANNEL}/decks`, all: [CHANNEL], visible: [CHANNEL] },
  // Hidden: no relation reaches it, the owner's included.
  'in a hidden private channel': { root: `${CHANNEL}/decks`, all: [CHANNEL], visible: [] },
  'under /Channels, not private': { root: '/Channels/00000000-0000-4000-8000-0000000000c2/decks', all: [CHANNEL], visible: [] },
};

function row(visibility: ArtifactVisibility, who: Who, root: string): ArtifactRow {
  return { projectId: PROJECT, root, visibility, createdByUserId: OWNER, sharedWithUserIds: SHARED[who] } as ArtifactRow;
}

function viewer(who: Who, manageAny: boolean, place: Place): Viewer {
  const p = PLACES[place];
  return { userId: USER[who], projectWrite: false, manageAny, privateFolders: new Set(p.visible), allPrivateFolders: new Set(p.all), channelFolder: null };
}

const cases: Array<{ name: string; row: ArtifactRow; viewer: Viewer; expected: [boolean, boolean] }> = [];
for (const visibility of Object.keys(OUTSIDE) as ArtifactVisibility[]) {
  for (const who of Object.keys(USER) as Who[]) {
    for (const manageAny of [false, true]) {
      for (const place of Object.keys(PLACES) as Place[]) {
        const outside = OUTSIDE[visibility][who][manageAny ? 'manageAny' : 'plain'];
        cases.push({
          name: `${visibility}, ${who}${manageAny ? ', project.artifact.manage' : ''}, ${place}`,
          row: row(visibility, who, PLACES[place].root),
          viewer: viewer(who, manageAny, place),
          expected: place === 'in a hidden private channel' ? [false, false] : outside,
        });
      }
    }
  }
}

describe('artifact access decides as before', () => {
  test('the table covers every case', () => expect(cases).toHaveLength(3 * 5 * 2 * 4));
  for (const c of cases) {
    test(c.name, async () => {
      expect([await canView(c.row, c.viewer), await canManage(c.row, c.viewer)]).toEqual(c.expected);
    });
  }
});
