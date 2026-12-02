import { describe, expect, test } from 'bun:test';

import { features, Lips, rawViseme, type Viseme } from './lipsync';

const BIN_HZ = 24_000 / 1024;
const BINS = 512;

/** A spectrum in dB with energy at the given bands: [centre Hz, width Hz, dB per bin]; −110 dB elsewhere. */
function spectrum(...bands: [number, number, number][]): Float32Array {
  const db = new Float32Array(BINS).fill(-110);
  for (const [centre, width, level] of bands) {
    for (let i = 0; i < BINS; i++) {
      const hz = i * BIN_HZ;
      if (Math.abs(hz - centre) <= width / 2) db[i] = Math.max(db[i], level);
    }
  }
  return db;
}

/**
 * A voiced spectrum: a glottal source falling about 9 dB an octave above 200 Hz, with formant peaks (Hz, gain dB,
 * bandwidth Hz) on top. Formants are the average adult female values (Hillenbrand et al. 1995).
 */
function vowel(...formants: [number, number, number][]): Float32Array {
  const db = new Float32Array(BINS);
  for (let i = 0; i < BINS; i++) {
    const hz = Math.max(i * BIN_HZ, 80);
    let level = -45 - 9 * Math.log2(Math.max(hz, 200) / 200);
    for (const [f, gain, width] of formants) level += gain * Math.exp(-(((hz - f) / width) ** 2));
    db[i] = level;
  }
  return db;
}
const AH = vowel([921, 20, 160], [1526, 14, 180], [2800, 10, 250]); // /ɑ/ "father"
const EE = vowel([437, 20, 120], [2761, 26, 300], [3300, 16, 300]); // /i/ "see": rounding ratio about −15 dB, as measured
const OO = vowel([460, 20, 120], [1106, 12, 150], [2700, 4, 300]); // /u/ "you"
const SS = spectrum([220, 60, -75], [6500, 5000, -45]); // /s/: a hiss above 4 kHz
const SILENCE = new Float32Array(BINS).fill(-Infinity);

function shapeOf(db: Float32Array) {
  return rawViseme(features(db, BIN_HZ), 0);
}

describe('lip sync: one frame', () => {
  test('digital silence is closed', () => {
    const lips = new Lips();
    expect(lips.update(SILENCE, BIN_HZ, 0, 1 / 60)).toBe('X');
  });
  test('an open vowel is wide or mid', () => expect(['D', 'C']).toContain(shapeOf(AH)));
  test('the rounding ratio tells EE from OO, as measured on real voices (−12 to −17 dB vs −25 to −37 dB)', () => {
    expect(features(EE, BIN_HZ).front).toBeGreaterThan(-18);
    expect(features(EE, BIN_HZ).front).toBeLessThan(-11);
    expect(features(OO, BIN_HZ).front).toBeLessThan(-25);
  });
  test('a front vowel is spread or mid, never round', () => expect(['B', 'C']).toContain(shapeOf(EE)));
  test('a quieter front vowel shows teeth', () => expect(rawViseme(features(EE, BIN_HZ), -14)).toBe('B'));
  test('a rounded vowel is round or puckered', () => expect(['O', 'U']).toContain(shapeOf(OO)));
  test('a hiss shows teeth', () => expect(shapeOf(SS)).toBe('B'));
  test('quiet, against a loud recent peak, is closed', () => {
    expect(rawViseme(features(AH, BIN_HZ), -35)).toBe('X');
  });
});

describe('lip sync: over time', () => {
  /** Feeds `frames` (one spectrum each, 60 fps) and returns the shapes shown. */
  function play(frames: Float32Array[]) {
    const lips = new Lips();
    return frames.map((db, i) => lips.update(db, BIN_HZ, i / 60, 1 / 60));
  }
  const changes = (shapes: Viseme[]) => shapes.filter((shape, i) => i > 0 && shape !== shapes[i - 1]).length;

  test('a shape must hold before it shows: a one-frame hiss inside a vowel changes nothing', () => {
    const frames = Array.from({ length: 30 }, (_, i) => (i === 15 ? SS : AH));
    const shapes = play(frames);
    expect(shapes.slice(10).every((shape) => shape === shapes[10])).toBe(true);
  });

  test('raw shapes flipping every frame do not flicker the mouth', () => {
    const frames = Array.from({ length: 60 }, (_, i) => (i % 2 ? AH : OO));
    expect(changes(play(frames))).toBeLessThanOrEqual(2);
  });

  test('a held change shows after about 80 ms', () => {
    const frames = [...Array.from({ length: 20 }, () => AH), ...Array.from({ length: 20 }, () => OO)];
    const shapes = play(frames);
    const switched = shapes.findIndex((shape, i) => i >= 20 && (shape === 'O' || shape === 'U'));
    expect((switched - 20) / 60).toBeGreaterThanOrEqual(0.08);
    expect((switched - 20) / 60).toBeLessThan(0.2);
  });

  test('a P between vowels closes the lips: a 100 ms dip of 15 dB, still voiced', () => {
    const dip = AH.map((v) => v - 15);
    const frames = [...Array.from({ length: 20 }, () => AH), ...Array.from({ length: 6 }, () => dip), ...Array.from({ length: 20 }, () => AH)];
    const shapes = play(frames);
    expect(shapes.slice(20, 30)).toContain('X');
    expect(shapes[45]).not.toBe('X');
  });

  test('wide to closed passes through mid', () => {
    const frames = [...Array.from({ length: 20 }, () => AH), ...Array.from({ length: 20 }, () => SILENCE)];
    const shapes = play(frames);
    expect(shapes[19]).toBe('D');
    const wideAt = shapes.lastIndexOf('D');
    expect(shapes[wideAt + 1]).toBe('C');
    expect(shapes[39]).toBe('X');
  });
});
