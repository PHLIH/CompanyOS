import { describe, expect, test } from 'bun:test';

import { Wardrobe } from './outfits';

describe('Wardrobe.wear', () => {
  test('reports whether anything changed: the first `none` on load does not, a new job does', () => {
    const wardrobe = new Wardrobe();
    expect(wardrobe.wear('none', 0)).toBe(false);
    expect(wardrobe.wear('engineer', 1)).toBe(true);
    expect(wardrobe.wear('engineer', 2)).toBe(false);
  });
});
