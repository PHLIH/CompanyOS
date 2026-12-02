import { describe, expect, test } from 'bun:test';

import { CONDUCT, Conduct, type ConductInput } from './conduct';
import { FACE_COLUMNS, MOUTH_ROW } from './expressions';
import { squashEyes } from './face';

/** A repeatable random source (mulberry32). */
function seeded(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const DT = 1 / 60;

/** A caller telling a story: phrases of 1.5–3 s (syllables at 4 Hz, one in five stressed), pauses of 0.3–0.6 s. */
function story(seed: number) {
  const rand = seeded(seed);
  const segments: { end: number; talk: boolean }[] = [];
  for (let t = 0; t < 900; ) {
    t += 1.5 + 1.5 * rand();
    segments.push({ end: t, talk: true });
    t += 0.3 + 0.3 * rand();
    segments.push({ end: t, talk: false });
  }
  const stressed = new Map<number, boolean>();
  return (time: number) => {
    const segment = segments.find((x) => time < x.end)!;
    if (!segment.talk) return 0.002;
    const syllable = Math.floor(time * 4);
    if (!stressed.has(syllable)) stressed.set(syllable, rand() < 0.2);
    return stressed.get(syllable) ? 0.12 : 0.03 + 0.03 * Math.abs(Math.sin(time * 25));
  };
}
const base: Omit<ConductInput, 'time'> = {
  dt: DT,
  onCall: false,
  speaking: false,
  level: 0,
  heard: null,
  pointerX: 0,
  pointerY: 0,
  canBlink: true,
  eyesBusy: false,
};

/** Runs `conduct` from `from` to `to` seconds; `at(t)` gives the inputs that change; `see` gets each output. */
function run(
  conduct: Conduct,
  from: number,
  to: number,
  at: (t: number) => Partial<ConductInput>,
  see: (t: number, out: Conduct['out']) => void = () => {},
) {
  for (let t = from; t < to; t += DT) see(t, conduct.update({ ...base, ...at(t), time: t }));
}

function blinksPerMinute(input: Partial<ConductInput>, seconds = 600) {
  const conduct = new Conduct(seeded(7));
  let blinks = 0;
  let shut = false;
  run(conduct, 0, seconds, () => input, (_, out) => {
    if (out.lid >= 0.99 && !shut) blinks++;
    shut = out.lid >= 0.99;
  });
  return (blinks / seconds) * 60;
}

describe('Conduct: blinks', () => {
  test('about 17 blinks a minute at rest, 23 listening, 26 speaking', () => {
    const idle = blinksPerMinute({});
    const listening = blinksPerMinute({ onCall: true, heard: 0 });
    const speaking = blinksPerMinute({ onCall: true, heard: 0, speaking: true, level: 0.3 });
    expect(idle).toBeGreaterThan(14);
    expect(idle).toBeLessThan(22);
    expect(listening).toBeGreaterThan(19);
    expect(listening).toBeLessThan(28);
    expect(speaking).toBeGreaterThan(22);
    expect(speaking).toBeLessThan(31);
  });

  test('a blink closes fast and opens slower, all in under a quarter second', () => {
    const conduct = new Conduct(seeded(1));
    const lids: number[] = [];
    run(conduct, 0, 6, () => ({}), (_, out) => lids.push(out.lid));
    const first = lids.findIndex((lid) => lid > 0);
    const shut = lids.findIndex((lid, i) => i > first && lid >= 0.99);
    const open = lids.findIndex((lid, i) => i > shut && lid === 0);
    const { close, hold, open: lift } = CONDUCT.blinkShape;
    expect(first).toBeGreaterThan(0);
    expect((shut - first) * DT).toBeLessThanOrEqual(close + DT);
    expect((open - shut) * DT).toBeGreaterThan(close);
    expect((open - first) * DT).toBeLessThanOrEqual(close + hold + lift + 2 * DT);
  });

  test('a face that cannot blink never closes', () => {
    const conduct = new Conduct(seeded(2));
    run(conduct, 0, 30, () => ({ canBlink: false }), (_, out) => expect(out.lid).toBe(0));
  });
});

describe('Conduct: listening', () => {
  test('about 7 nods a minute while she listens to a story, none while she speaks', () => {
    const voice = story(42);
    const conduct = new Conduct(seeded(9));
    let nods = 0;
    let nodding = false;
    run(conduct, 0, 300, (t) => ({ onCall: true, heard: voice(t) }), (_, out) => {
      if (out.nod > 0 && !nodding) nods++;
      nodding = out.nod > 0;
    });
    // Hömke 2018: 7.4 ± 2.6 listener responses a minute.
    expect(nods / 5).toBeGreaterThan(4.8);
    expect(nods / 5).toBeLessThan(10);
    const speaking = new Conduct(seeded(9));
    run(speaking, 0, 60, (t) => ({ onCall: true, heard: voice(t), speaking: true, level: 0.02 }), (_, out) => expect(out.nod).toBeLessThanOrEqual(CONDUCT.phraseDip));
  });

  test('eye contact about 85% of the time while she listens', () => {
    const voice = story(7);
    const conduct = new Conduct(seeded(3));
    let contact = 0;
    let frames = 0;
    run(conduct, 0, 300, (t) => ({ onCall: true, heard: voice(t) }), (_, out) => {
      frames++;
      if (out.gazeX === 0 && out.gazeY === 0) contact++;
    });
    expect(contact / frames).toBeGreaterThan(0.75);
    expect(contact / frames).toBeLessThan(0.93);
  });

  test('a short "mm" earns no nod', () => {
    const conduct = new Conduct(seeded(3));
    let nodded = false;
    run(conduct, 0, 3, (t) => ({ onCall: true, heard: t < 0.4 ? 0.05 : 0.001 }), (_, out) => (nodded ||= out.nod > 0));
    expect(nodded).toBe(false);
  });

  test('when the caller finishes, she looks away to think, into the start of her answer, then back', () => {
    // Andrist 2014: the look away starts before the answer and ends 1–2 s into it.
    let early = 0;
    for (let seed = 1; seed <= 20; seed++) {
      const conduct = new Conduct(seeded(seed));
      const gaze: { t: number; away: boolean }[] = [];
      run(
        conduct,
        0,
        6.5,
        (t) => ({ onCall: true, heard: t < 2 ? 0.05 : 0.001, speaking: t > 3.4, level: t > 3.4 ? 0.3 : 0 }),
        (t, out) => gaze.push({ t, away: out.gazeX !== 0 || out.gazeY !== 0 }),
      );
      const between = (from: number, to: number) => gaze.filter((g) => g.t > from && g.t < to);
      expect(between(2.8, 3.4).every((g) => g.away)).toBe(true);
      if (between(3.45, 4.35).every((g) => g.away)) early++;
      expect(between(5.3, 6.4).every((g) => !g.away)).toBe(true);
    }
    expect(early).toBe(20);
  });

  test('on a call she holds eye contact instead of following the pointer, even at the edge', () => {
    const conduct = new Conduct(seeded(5));
    let centred = 0;
    let frames = 0;
    // Outside her own glances away, the eyes stay on the viewer.
    run(conduct, 0, 30, () => ({ onCall: true, heard: 0, pointerX: 0.95, pointerY: 0.9 }), (_, out) => {
      frames++;
      if (out.gazeX === 0 && out.gazeY === 0) centred++;
    });
    expect(centred / frames).toBeGreaterThan(0.75);
  });
});

describe('Conduct: speaking', () => {
  test('starting to speak cold, she usually looks away to take the floor, and back within 1.8 s', () => {
    let averted = 0;
    for (let seed = 1; seed <= 20; seed++) {
      const conduct = new Conduct(seeded(seed));
      let early = false;
      run(conduct, 0, 3.2, (t) => ({ onCall: true, heard: 0, speaking: t > 1, level: t > 1 ? 0.2 : 0 }), (t, out) => {
        const away = out.gazeX !== 0 || out.gazeY !== 0;
        if (t > 1.05 && t < 1.3 && away) early = true;
        if (t > 2.85 && t < 3.2) expect(away).toBe(false);
      });
      if (early) averted++;
    }
    expect(averted).toBeGreaterThan(9);
  });

  test('loud syllables give small head beats', () => {
    const conduct = new Conduct(seeded(6));
    let beat = 0;
    run(
      conduct,
      0,
      3,
      (t) => ({ onCall: true, heard: 0, speaking: true, level: Math.floor(t * 4) % 2 ? 0.9 : 0.1 }),
      (_, out) => (beat = Math.max(beat, out.nod)),
    );
    expect(beat).toBeGreaterThan(0.01);
    expect(beat).toBeLessThanOrEqual(Math.max(CONDUCT.beatDepth, CONDUCT.phraseDip) + 0.001);
  });
});

describe('squashEyes', () => {
  const draw = (rows: string[]) => rows.flatMap((row) => [...row].map((c) => c === '#'));
  const read = (eyes: boolean[]) =>
    Array.from({ length: MOUTH_ROW }, (_, r) => eyes.slice(r * FACE_COLUMNS, (r + 1) * FACE_COLUMNS).map((on) => (on ? '#' : ' ')).join(''));
  const _ = ' '.repeat(20);
  const NEUTRAL = [_, '    ###      ###    ', '   #####    #####   ', '   #####    #####   ', '   #####    #####   ', '   #####    #####   ', '    ###      ###    ', _];
  const MAD = ['  ###          ###  ', '     ##      ##     ', _, '   ####      ####   ', '   #####    #####   ', '   #####    #####   ', '    ###      ###    ', _];

  test('shut, each eye is one line as wide as the eye', () => {
    const eyes = draw(NEUTRAL);
    squashEyes(eyes, 1);
    expect(read(eyes)).toEqual([_, _, _, _, '   #####    #####   ', _, _, _]);
  });

  test('half shut, the eye keeps its middle rows', () => {
    const eyes = draw(NEUTRAL);
    squashEyes(eyes, 0.5);
    expect(read(eyes).filter((row) => row.includes('#')).length).toBe(3);
  });

  test('brows stay up while the eyes close', () => {
    const eyes = draw(MAD);
    squashEyes(eyes, 1);
    const rows = read(eyes);
    expect(rows[0]).toBe(MAD[0]);
    expect(rows[1]).toBe(MAD[1]);
    expect(rows.slice(2).filter((row) => row.includes('#')).length).toBe(1);
  });
});

describe('Conduct: handing over the turn', () => {
  test('the last 2.4 s of a long answer are eye contact, every time', () => {
    for (let seed = 1; seed <= 30; seed++) {
      const conduct = new Conduct(seeded(seed));
      // A 10 s answer from t = 1: the remaining speech counts down from 10 s.
      run(
        conduct,
        0,
        11,
        (t) => ({ onCall: true, heard: 0, speaking: t > 1, level: t > 1 ? 0.25 : 0, voiceRemaining: t > 1 ? Math.max(0, 11 - t) : null }),
        (t, out) => {
          if (t > 8.65 && t < 11) expect(out.gazeX === 0 && out.gazeY === 0).toBe(true);
        },
      );
    }
  });

  test('a short answer ("Sure thing.") does not look away to take the floor', () => {
    for (let seed = 1; seed <= 30; seed++) {
      const conduct = new Conduct(seeded(seed));
      run(
        conduct,
        0,
        3,
        (t) => ({ onCall: true, heard: 0, speaking: t > 1 && t < 2.5, level: 0.25, voiceRemaining: t > 1 && t < 2.5 ? 2.5 - t : null }),
        (t, out) => {
          if (t > 1 && t < 2.5) expect(out.gazeX === 0 && out.gazeY === 0).toBe(true);
        },
      );
    }
  });

  test('without the queued-speech signal she behaves as before (looks away at the start of most answers)', () => {
    let averted = 0;
    for (let seed = 1; seed <= 20; seed++) {
      const conduct = new Conduct(seeded(seed));
      let away = false;
      run(conduct, 0, 1.4, (t) => ({ onCall: true, heard: 0, speaking: t > 1, level: 0.2 }), (t, out) => {
        if (t > 1.05 && (out.gazeX !== 0 || out.gazeY !== 0)) away = true;
      });
      if (away) averted++;
    }
    expect(averted).toBeGreaterThan(9);
  });
});
