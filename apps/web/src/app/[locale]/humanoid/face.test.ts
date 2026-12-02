import { describe, expect, test } from 'bun:test';

import { Face } from './face';
import { wireUniforms } from './wireframe';

const face = () => new Face({ color: 0xffffff }, wireUniforms(0x888888, 1, 0.5));

describe('Face: what is on show', () => {
  test('the wake-up: asleep until it starts, then a wide-eyed flash, then the chosen face', () => {
    const f = face();
    f.flash('sleepy', Infinity);
    expect(f.current(0)).toBe('sleepy');
    expect(f.current(30)).toBe('sleepy');
    f.sequence([
      { expression: 'sleepy', seconds: 0.5 },
      { expression: 'surprised', seconds: 0.22 },
    ]);
    expect(f.current(40)).toBe('sleepy');
    expect(f.current(40.6)).toBe('surprised');
    expect(f.current(40.8)).toBe('neutral');
  });

  test('a reaction beats her feeling, her feeling beats the chosen face', () => {
    const f = face();
    f.set('curious');
    expect(f.current(0)).toBe('curious');
    f.feel('mad');
    expect(f.current(0)).toBe('mad');
    f.react('surprised', 1);
    expect(f.current(1)).toBe('surprised');
    expect(f.current(2.1)).toBe('mad');
    f.feel(null);
    expect(f.current(2.2)).toBe('curious');
  });
});
