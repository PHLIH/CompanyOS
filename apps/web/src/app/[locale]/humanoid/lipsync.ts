/**
 * Her mouth shape from the sound of her voice alone: no transcript timing reaches the page, only the audio she plays.
 *
 * Six shapes, Rhubarb's letters (the Hanna-Barbera minimum set): X closed (rest, M/B/P, nasals), B teeth (EE/IH,
 * S/Z/SH/T/K), C mid-open (EH/AE), D wide (AA/AH), O round (AW/OH), U pucker (OO/W).
 *
 * Each frame reads band energies from the voice's spectrum (about 23 Hz bins):
 * - loudness against its own recent peak (quiet → closed);
 * - fricative energy above 4 kHz (→ teeth);
 * - nasal murmur below 350 Hz (→ closed);
 * - rounding: energy at 1.8–3.5 kHz (the second formant of front vowels) against 250–1100 Hz (→ round or pucker);
 * - openness: 600–1100 Hz (a high first formant) against 200–600 Hz, blended with loudness (→ mid or wide).
 * Spectral centroid cannot tell EE from OO (it follows openness), these two ratios can: 87% right on spread / open /
 * round across 528 adult female vowels (Hillenbrand et al. 1995), stable for thresholds ±2 dB around these.
 *
 * Timing: a shape holds at least 80 ms, so the mouth never flickers (Rhubarb: 70 ms minimum; shorter flickers); the
 * majority of the last three raw reads decides; wide to closed passes through mid. Closing is faster: two closed
 * frames close the mouth (33 ms hold), because a P or B closure lasts only 40–120 ms; on her real voice the slower
 * 50 ms hold missed every closure in "Peter Piper".
 * The mouth trails the sound by about 20–40 ms (analysis window + frame), inside the 45 ms at which people notice
 * sound leading picture (ITU-R BT.1359-1).
 *
 * Algorithm after wawa-lipsync, HeadAudio, TalkingHead (all MIT) and Rhubarb Lip Sync (MIT), thresholds measured.
 */

export type Viseme = 'X' | 'B' | 'C' | 'D' | 'O' | 'U';

/** Thresholds in dB, and the timing, in seconds. */
export const LIPS = {
  /** Below this absolute level (summed power, dB) there is no voice at all: closed, and the peak does not learn it. */
  floor: -70,
  /** Below this, relative to the recent peak, the mouth is closed; the peak decays this fast (dB/s). */
  quiet: -30,
  peakDecay: 3,
  /** Fricatives: energy 4–11 kHz against 80 Hz–4 kHz. */
  fricative: -5,
  /** Nasals: 80–350 Hz against 350–800 Hz, and 80–500 Hz against 500 Hz–4 kHz. */
  nasal: 6,
  nasalLow: 15,
  /** Rounded vowels: 1.8–3.5 kHz against 250–1100 Hz below this. */
  round: -23,
  /** Jaw (0–1): half loudness, half openness. Round above this is O, else U; wide above `wide`, mid above `mid`. */
  roundOpen: 0.55,
  wide: 0.72,
  mid: 0.45,
  /**
   * A closure (P, B, M, and the stops between syllables): the level dips this many dB below its own maximum over
   * the last `dipWindow` seconds. Lips meeting is the most visible thing a mouth does; P/B close for 40–120 ms.
   */
  dip: 12,
  dipWindow: 0.15,
  hold: 0.08,
  holdClosed: 0.033,
  /** Wide straight to closed or teeth shows mid for this long. */
  between: 0.05,
};

/** Energy (linear power) in `lo`–`hi` Hz from a spectrum in dB. */
function energy(db: Float32Array, binHz: number, lo: number, hi: number): number {
  const from = Math.max(0, Math.round(lo / binHz));
  const to = Math.min(db.length - 1, Math.round(hi / binHz));
  let sum = 0;
  for (let i = from; i <= to; i++) sum += 10 ** (db[i] / 10);
  return sum;
}

const ratio = (a: number, b: number) => 10 * Math.log10((a + 1e-12) / (b + 1e-12));
const unit = (x: number) => Math.max(0, Math.min(1, x));

/** The features of one spectrum frame, before any timing. Exposed for tests and tuning. */
export function features(db: Float32Array, binHz: number) {
  const top = Math.min(11_000, binHz * (db.length - 1));
  const e = (lo: number, hi: number) => energy(db, binHz, lo, Math.min(hi, top));
  return {
    level: 10 * Math.log10(e(80, 11_000) + 1e-12),
    fricative: ratio(e(4000, 11_000), e(80, 4000)),
    nasalLow: ratio(e(80, 500), e(500, 4000)),
    nasal: ratio(e(80, 350), e(350, 800)),
    open: ratio(e(600, 1100), e(200, 600)),
    front: ratio(e(1800, 3500), e(250, 1100)),
  };
}

/** The shape one frame calls for, given its features and loudness relative to the recent peak. */
export function rawViseme(f: ReturnType<typeof features>, relative: number): Viseme {
  if (relative < LIPS.quiet) return 'X';
  if (f.fricative > LIPS.fricative) return 'B';
  if (f.nasal > LIPS.nasal && f.nasalLow > LIPS.nasalLow) return 'X';
  const jaw = 0.5 * unit((relative + 24) / 18) + 0.5 * unit((f.open + 16) / 16);
  if (f.front < LIPS.round) return jaw > LIPS.roundOpen ? 'O' : 'U';
  if (jaw > LIPS.wide) return 'D';
  if (jaw > LIPS.mid) return 'C';
  return 'B';
}

/** One voice's mouth over time: features each frame, then the majority, the holds and the in-between. */
export class Lips {
  private peak = -Infinity;
  private recent: { time: number; level: number }[] = [];
  private raws: Viseme[] = [];
  private shown: Viseme = 'X';
  private pending: Viseme = 'X';
  private pendingSince = 0;
  private betweenUntil = -1;

  /** Closed and forgetting the voice's loudness: between calls, or when she falls silent for good. */
  reset() {
    this.peak = -Infinity;
    this.recent = [];
    this.raws = [];
    this.shown = this.pending = 'X';
    this.betweenUntil = -1;
  }

  /** The shape at `time` (seconds) for one frame of the voice's spectrum. */
  update(db: Float32Array, binHz: number, time: number, dt: number): Viseme {
    const f = features(db, binHz);
    const voiced = f.level > LIPS.floor;
    if (voiced) this.peak = Math.max(f.level, this.peak - LIPS.peakDecay * dt);
    this.recent.push({ time, level: voiced ? f.level : -Infinity });
    while (this.recent.length && this.recent[0].time < time - LIPS.dipWindow) this.recent.shift();
    const local = Math.max(...this.recent.map((r) => r.level));
    const closure = voiced && f.level < local - LIPS.dip;
    const raw = !voiced || closure ? 'X' : rawViseme(f, f.level - this.peak);
    this.raws.push(raw);
    if (this.raws.length > 3) this.raws.shift();
    const [a, b, c] = this.raws;
    // Two closed frames in a row close the mouth at once: a closure is short and must not be outvoted.
    const closing = raw === 'X' && this.raws[this.raws.length - 2] === 'X';
    const target = closing ? 'X' : c !== undefined && (a === b || a === c) ? a : c !== undefined && b === c ? b : raw;
    if (target !== this.pending) {
      this.pending = target;
      this.pendingSince = time;
    }
    const hold = target === 'X' || this.shown === 'X' ? LIPS.holdClosed : LIPS.hold;
    if (this.pending !== this.shown && time - this.pendingSince >= hold) {
      // Wide straight to closed or teeth would snap: the jaw passes through mid on the way.
      if (this.shown === 'D' && (this.pending === 'X' || this.pending === 'B')) this.betweenUntil = time + LIPS.between;
      this.shown = this.pending;
    }
    return time < this.betweenUntil ? 'C' : this.shown;
  }
}
