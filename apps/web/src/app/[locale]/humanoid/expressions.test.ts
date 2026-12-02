import { describe, expect, test } from 'bun:test';

import { EXPRESSION_KEYBOARD, EXPRESSION_KEYS, EXPRESSION_WORDS, EXPRESSIONS, FACE_COLUMNS, FACE_ROWS, meterHeight, SPEAKING_MOUTHS } from './expressions';
import { TONE_FACES } from './mood';

describe('expressions', () => {
  test.each(EXPRESSION_KEYS)('%s: every frame is 14 rows of 20 pixels', (name) => {
    const { pixels } = EXPRESSIONS[name];
    const frames = typeof pixels[0] === 'string' ? [pixels as readonly string[]] : (pixels as readonly (readonly string[])[]);
    for (const frame of frames) {
      expect(frame).toHaveLength(FACE_ROWS);
      for (const row of frame) {
        expect(row).toHaveLength(FACE_COLUMNS);
        expect(row).toMatch(/^[ #]+$/);
      }
    }
  });

  test('every expression has a key', () => {
    expect(EXPRESSION_KEYBOARD.length).toBe(EXPRESSION_KEYS.length);
  });

  test('every relay tone maps to a face that exists', () => {
    for (const face of Object.values(TONE_FACES)) expect(EXPRESSION_KEYS).toContain(face);
  });

  test('speaking mouths are 6 rows of 20 pixels', () => {
    for (const mouth of SPEAKING_MOUTHS) {
      expect(mouth).toHaveLength(FACE_ROWS - 8);
      for (const row of mouth) expect(row).toHaveLength(FACE_COLUMNS);
    }
  });

  test('the listening meter: room noise is one pixel, close speech is four', () => {
    expect(meterHeight(0)).toBe(1);
    expect(meterHeight(0.004)).toBe(1);
    expect(meterHeight(0.03)).toBe(3);
    expect(meterHeight(0.1)).toBe(4);
    expect(meterHeight(1)).toBe(4);
  });
});

describe('EXPRESSION_WORDS', () => {
  test('every expression has words for screen readers', () => {
    for (const name of EXPRESSION_KEYS) expect(EXPRESSION_WORDS[name]?.length).toBeGreaterThan(0);
  });
});
