import { feelingOf } from './emotion';
import type { ExpressionName } from './expressions';

/**
 * The delivery tones the voice relay judges for each of her replies (packages/voice/src/anticipate.ts `TONES`), as her
 * face wears them. The relay sends one as `{type: 'event', kind: 'tone'}` about 120 ms after the caller's turn ends,
 * before she answers, and only when the reply is not plain.
 */
export const TONE_FACES: Readonly<Record<string, ExpressionName>> = {
  warmly: 'happy',
  cheerfully: 'happy',
  'gently, softly': 'concerned',
  'with quiet concern': 'concerned',
  excitedly: 'excited',
  'seriously, calmly': 'stern',
  playfully: 'wink',
};

/** What happens on the call, as the mood takes it in. */
export type MoodEvent =
  | { type: 'line'; role?: string; text?: string }
  | { type: 'tone'; tone?: string }
  /** The call answered. */
  | { type: 'ready' }
  /** The relay dropped what she was saying: the caller cut in. */
  | { type: 'interrupted' }
  /** The relay was not sure it heard the caller right. */
  | { type: 'unsure' }
  /** Her agent's work came back. */
  | { type: 'result'; text?: string };

/** The caller's words that warm her up. */
const WARM_FACES: ReadonlySet<ExpressionName> = new Set(['happy', 'love', 'excited', 'wink']);

/** Anger at or above this shows as mad; between STERN_AT and this, she is still cool with you. */
export const MAD_AT = 0.55;
export const STERN_AT = 0.2;
/** Seconds for anger to halve: one insult is about 5 s mad and 14 s cool; each more insult adds to it. */
export const ANGER_HALF_LIFE = 6;
const ANGER_MAX = 2.4;
/**
 * Rapport: warm moments (thanks, love, good news, a shared joke, a reconciliation) add to it, an insult takes it away,
 * and it halves every WARMTH_HALF_LIFE seconds. Two warm moments close together, and each answer of hers ends with a
 * smile.
 */
export const WARM_AT = 0.6;
export const WARMTH_HALF_LIFE = 40;
const WARM_STEP = 0.5;
/** A reply's face stays this long after she stops speaking. */
const AFTERGLOW = 1.4;
/**
 * A reply's face is held at most this long into her answer: an expression held past about 4 s reads as put on
 * (Krumhuber & Kappas 2005: a 5 s apex looked faked next to 0.37 s; felt smiles last 0.5–4 s, Ekman & Friesen 1982).
 */
const REPLY_PEAK = 4;
/** Warmed up, she smiles this long as each answer of hers ends, instead of holding a smile. */
const WARM_SMILE = 2.5;
/** A reply's face that she never speaks is dropped after this. */
const UNSPOKEN = 9;

interface Reply {
  face: ExpressionName;
  at: number;
  spoke: boolean;
  /** When she started to speak with this face. */
  spokeAt: number;
  quietAt: number | null;
  /** Read from the caller's own words: the model's tone does not replace it. */
  fromWords: boolean;
}

/**
 * Her feelings during a call, from what the relay reports. Times are seconds on one clock (`performance.now() / 1000`).
 *
 * - Insults build anger that fades by itself: mad, then cool (stern), then herself again. More insults, longer anger;
 *   an apology lets most of it go.
 * - What the caller tells her (news, thanks, love) shows at once and holds through her whole answer.
 * - The relay's tone for her answer shows as she answers, unless the caller's words already set the face.
 * - Short reactions: a greeting when the call answers, surprised when she is cut off, curious when she may have
 *   misheard, pleased (or sorry) when work comes back.
 * - Rapport builds with warm moments and fades by itself; warmed up, she ends her answers with a smile.
 * - No face is held more than about 4 s into her answer: longer reads as put on.
 *
 * `feel` returns null when she has no feeling of her own; the page then shows the call's state (listening, thinking).
 */
export class Mood {
  private anger = 0;
  private angerSince = 0;
  private warmth = 0;
  private warmthSince = 0;
  /** Short reactions, each shown until its time, in order. */
  private flashes: { face: ExpressionName; until: number }[] = [];
  private reply: Reply | null = null;
  /** When her voice was last audible, as `feel` saw it, and whether it was a moment ago. */
  private voiceAt = -Infinity;
  private wasSpeaking = false;
  private greeted = false;

  reset() {
    this.voiceAt = -Infinity;
    this.wasSpeaking = false;
    this.greeted = false;
    this.anger = 0;
    this.warmth = 0;
    this.flashes = [];
    this.reply = null;
  }

  /** Rapport now, after its decay since it last changed. */
  warmthNow(now: number): number {
    return this.warmth * 0.5 ** (Math.max(0, now - this.warmthSince) / WARMTH_HALF_LIFE);
  }

  private warm(now: number, by: number) {
    this.warmth = Math.max(0, Math.min(2, this.warmthNow(now) + by));
    this.warmthSince = now;
  }

  /** Anger now, after its decay since it was last set. */
  angerNow(now: number): number {
    return this.anger * 0.5 ** (Math.max(0, now - this.angerSince) / ANGER_HALF_LIFE);
  }

  on(event: MoodEvent, now: number) {
    switch (event.type) {
      case 'ready':
        // A greeting: the eyes open wide for a moment (the brow flash people give on meeting), then a smile. Once a
        // call: a redial after a dropped connection sends `ready` again, mid-conversation.
        if (this.greeted) return;
        this.greeted = true;
        return this.show(now, ['surprised', 0.22], ['happy', 1.4]);
      case 'interrupted':
        // The relay clears playback at every new turn; only a clear while she is talking cuts her off.
        if (now - this.voiceAt > 0.3) return;
        this.reply = null;
        return this.show(now, ['surprised', 0.6]);
      case 'unsure':
        return this.show(now, ['curious', 1.8]);
      case 'result':
        return this.show(now, [/^the agent failed/i.test(event.text ?? '') ? 'sad' : 'happy', 1.6]);
      case 'tone': {
        const face = TONE_FACES[event.tone ?? ''];
        if (!face || (this.reply?.fromWords && now - this.reply.at < 4)) return;
        this.reply = { face, at: now, spoke: false, spokeAt: 0, quietAt: null, fromWords: false };
        return;
      }
      case 'line':
        return this.onLine(event, now);
    }
  }

  private onLine(line: { role?: string; text?: string }, now: number) {
    const feeling = feelingOf(line);
    if (line.role !== 'user') {
      // Her own line arrives once said: it colours the moment after, unless her answer already had a face.
      if (feeling.face && !this.reply) this.show(now, [feeling.face, 1.8]);
      return;
    }
    if (feeling.insult) {
      // Shouted, it stings more: "YOU ARE USELESS!!" counts up to twice.
      this.anger = Math.min(ANGER_MAX, this.angerNow(now) + (feeling.intensity ?? 1));
      this.angerSince = now;
      this.warmth = 0;
      this.warmthSince = now;
      this.reply = null;
      this.flashes = [];
      return;
    }
    const anger = this.angerNow(now);
    const forgiven = feeling.apology && anger >= STERN_AT;
    if (forgiven) {
      this.anger = anger * 0.25;
      this.angerSince = now;
      this.warm(now, WARM_STEP);
    }
    if (feeling.face && WARM_FACES.has(feeling.face)) this.warm(now, WARM_STEP * (feeling.intensity ?? 1));
    if (!feeling.face) return forgiven ? this.show(now, ['happy', 1.4]) : undefined;
    if (feeling.holds) {
      this.reply = { face: feeling.face, at: now, spoke: false, spokeAt: 0, quietAt: null, fromWords: true };
      this.flashes = [];
    } else {
      this.show(now, [feeling.face, feeling.face === 'curious' ? 1.2 : 2]);
    }
  }

  /** Shows the faces one after another from `now`, each for its seconds, replacing any reaction on show. */
  private show(now: number, ...beats: [ExpressionName, number][]) {
    let at = now;
    this.flashes = beats.map(([face, seconds]) => ({ face, until: (at += seconds) }));
  }

  /**
   * Her face now, or null for none of her own. `speaking`: her voice is audible. `hearing`: the caller's voice is.
   */
  feel(now: number, speaking: boolean, hearing: boolean): ExpressionName | null {
    if (speaking) this.voiceAt = now;
    const ended = this.wasSpeaking && !speaking;
    this.wasSpeaking = speaking;
    const reply = this.reply;
    if (reply) {
      if (speaking) {
        if (!reply.spoke) reply.spokeAt = now;
        reply.spoke = true;
        reply.quietAt = null;
      } else if (reply.spoke && reply.quietAt === null) {
        reply.quietAt = now;
      }
      const said = reply.quietAt !== null && now - reply.quietAt > AFTERGLOW;
      const unsaid = !reply.spoke && now - reply.at > UNSPOKEN;
      const held = reply.spoke && now - reply.spokeAt > REPLY_PEAK;
      // The caller talks again after she answered: her attention goes back to them.
      const moved = reply.spoke && !speaking && hearing;
      if (said || unsaid || held || moved) this.reply = null;
    }
    // Warmed up, each answer of hers ends with a smile.
    if (ended && !this.reply && !this.flashes.length && this.warmthNow(now) >= WARM_AT && this.angerNow(now) < STERN_AT) {
      this.show(now, ['happy', WARM_SMILE]);
    }
    while (this.flashes.length && now >= this.flashes[0].until) this.flashes.shift();
    const anger = this.angerNow(now);
    if (anger >= MAD_AT) return 'mad';
    if (this.flashes.length) return this.flashes[0].face;
    if (this.reply) return this.reply.face;
    if (anger >= STERN_AT) return 'stern';
    return null;
  }
}
