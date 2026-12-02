/**
 * How she carries herself in a conversation: where she looks, when she blinks, when she nods. The face (face.ts)
 * draws what this decides; the mood (mood.ts) decides what she feels. Every timing below is a named constant with the
 * study it comes from.
 *
 * Inputs are what the page knows each frame: her own voice (on and level), the caller's microphone level, the pointer.
 * There is no pitch and no live transcript (the caller's words arrive 0.5–1.5 s after they stop, past the 700 ms at
 * which a silence starts to mean something), so pauses and turns are read from the caller's voice energy.
 *
 * Sources:
 * - Andrist, Tan, Gleicher, Mutlu, "Conversational gaze aversion for humanlike robots", HRI 2014: gaze aversion
 *   timings from 24 human pairs; well-timed aversion made people wait 6.65 s before interrupting (4.76 s with a fixed
 *   stare) and rate the robot more thoughtful.
 * - Kendon 1967; Ho, Foulsham, Kingstone 2015: speakers look away as they start and back by the end.
 * - Binetti et al. 2016: preferred eye contact 3.3 s on average, 2–5 s for most people.
 * - Bentivoglio et al. 1997: 17 blinks/min at rest, 26/min in conversation. Takashima 2008: 18/min reads friendliest,
 *   36/min "inactive". Trutoiu et al. 2011: 233–300 ms blinks look most natural; full closure; the lid opens ~2×
 *   slower than it closes. Hömke, Holler, Levinson 2018: a long (~600 ms) listener blink signals "understood".
 * - Nakano & Kitazawa 2010: listeners blink 0.25–0.5 s after a speaker's pause.
 * - Ward & Tsukahara 2000; Gratch et al. 2006/2007 (Rapport Agent): nods after ≥700 ms of speech, at pauses and
 *   loudness peaks; badly timed nods distract. Oertel et al. 2016: attentive nods ~780 ms, ~4.7° down.
 *   Hömke 2018: 7.4 listener responses a minute.
 * - Graf et al. 2002; Munhall et al. 2004: speakers nod on stressed syllables at natural size, with a small dip at
 *   the start of a phrase; doubled head motion hurts.
 */

/** Seconds and radians. Ranges are [min, max], drawn uniformly. */
export const CONDUCT = {
  /**
   * Mean time between spontaneous blinks. With the blinks that come with gaze shifts, pauses and turn ends, the total
   * is about 17/min at rest, 23/min listening and 26/min speaking (conduct.test.ts measures it).
   */
  blinkEvery: { idle: 4.4, listening: 3.25, speaking: 2.85 },
  /** A blink: the lid drops fast, rests, and lifts about twice as slow; 260 ms in all. */
  blinkShape: { close: 0.075, hold: 0.035, open: 0.15 },
  /** The long blink a listener gives when a turn ends: "understood". About 600 ms. */
  longBlinkShape: { close: 0.1, hold: 0.33, open: 0.17 },
  longBlinkOnTurnEnd: 0.4,
  /** Some blinks come in pairs. No new blink within this long of the last, except the second of a pair. */
  doubleBlink: 0.12,
  blinkGap: 0.6,
  /** Chance of a blink with a gaze shift, and at the end of her own turn. */
  blinkOnShift: 0.35,
  blinkOnTurnEnd: 0.6,
  /** Chance of a blink after a pause of the caller's, and its delay. */
  blinkOnCallerPause: 0.3,
  callerPauseBlinkDelay: [0.25, 0.5] as const,

  /** The caller is talking above this microphone level (RMS, about −36 dBFS). */
  talkRms: 0.016,
  /** A dip in the caller's voice this long is a pause; this long after enough speech, their turn is over. */
  pause: 0.25,
  turnEnd: 0.7,
  /** Speech before a pause or a peak that earns a nod, and before a silence that counts as a finished turn. */
  talkForNod: 0.7,
  talkForTurn: 0.8,
  /** Listener nods: chance at a pause, chance at a loudness peak, delay, spacing, depth and length. */
  nodChance: 0.24,
  peakNodChance: 0.07,
  /** A loudness peak: the caller's level above this many times their running level, and above `peakRms`. */
  peakRatio: 2,
  peakRms: 0.04,
  nodDelay: [0.1, 0.3] as const,
  nodSpacing: 0.8,
  nodDepth: 0.075,
  nodLength: 0.65,
  doubleNod: 0.25,

  /**
   * Thinking (Andrist's cognitive aversion): from the end of the caller's turn she looks away, mostly up, and keeps
   * looking away into her answer, back about 1–1.8 s after she starts; 3.5 s at most if she does not answer.
   */
  thinkMax: 3.5,
  thinkIntoSpeech: [1.0, 1.8] as const,
  /** Holding the floor: when she starts without having thought aloud first, she looks away for 0.8–1.8 s. */
  floorAvert: 0.7,
  floorFor: [0.8, 1.8] as const,
  /** Glances away so eye contact never becomes a stare: 1.6–2.3 s every 3.4–6.1 s speaking, shorter and rarer listening. */
  speakGlanceEvery: [3.4, 6.1] as const,
  speakGlanceFor: [1.6, 2.3] as const,
  listenGlanceEvery: [5.3, 9.1] as const,
  listenGlanceFor: [0.85, 1.4] as const,
  /** Where she looks when she looks away (Andrist): thinking mostly up, holding the floor and glances mostly aside. */
  thinkDirections: { up: 0.39, side: 0.31, down: 0.3 },
  floorDirections: { up: 0.14, side: 0.58, down: 0.28 },
  glanceDirections: { up: 0.21, side: 0.49, down: 0.3 },
  /**
   * Head turn with a look away: about 9° aside, 6° up, 7° down for thinking and the floor; glances at 0.4× of that.
   * Smaller than Andrist's 20–28°: she is framed close, like a video call.
   */
  avertHead: { side: 0.16, up: 0.11, down: 0.12 },
  glanceHead: 0.4,

  /**
   * Handing over the turn: eye contact for her last ~2.4 s of speech (Andrist 2014: 2.41 ± 0.56 s), so the caller
   * sees the turn is theirs. The relay sends speech seconds ahead of the sound, so the end is known in advance.
   */
  yieldGaze: 2.4,
  /** Head beats on stressed syllables while she speaks, and a small dip as each phrase starts. */
  beatDepth: 0.022,
  beatSpacing: 0.3,
  phraseDip: 0.03,
  phraseGap: 0.35,
  /** Never still: slow, faint head motion under everything (Andrist ran Perlin noise on the head throughout). */
  idleSway: 0.012,
  /** Off a call she follows the pointer and glances around. */
  idleGlanceEvery: [1.4, 4.2] as const,
};

export interface ConductInput {
  time: number;
  dt: number;
  /** A call is on: she keeps eye contact with the viewer instead of following the pointer. */
  onCall: boolean;
  /** Her voice is audible, and its level 0..1. */
  speaking: boolean;
  level: number;
  /** The caller's microphone level (RMS) on a call, else null. */
  heard: number | null;
  /** Pointer, −1..1, +x right, +y up. */
  pointerX: number;
  pointerY: number;
  /** The face shown allows a blink (not closed, crossed out or hearts). */
  canBlink: boolean;
  /** The face shown moves its own eyes (thinking, loading): no gaze on top. */
  eyesBusy: boolean;
  /** Seconds of her speech left to play while she speaks (known ahead from the queued audio), else null. */
  voiceRemaining?: number | null;
}

export interface ConductOutput {
  /** Eye shift on the display, whole pixels: +x right, +y down. */
  gazeX: number;
  gazeY: number;
  /** Lid closure, 0 open to 1 shut. */
  lid: number;
  /** Head pitch to add, radians, + is chin down (nods and beats). */
  nod: number;
  /** Where the head aims, radians: yaw + toward screen right, pitch + chin down. */
  headYaw: number;
  headPitch: number;
}

type Range = readonly [number, number];
type Directions = { up: number; side: number; down: number };
type AsideKind = 'think' | 'floor' | 'glance';
interface Aside {
  kind: AsideKind;
  x: number;
  y: number;
  yaw: number;
  pitch: number;
  until: number;
}
type Shape = { close: number; hold: number; open: number };

export class Conduct {
  readonly out: ConductOutput = { gazeX: 0, gazeY: 0, lid: 0, nod: 0, headYaw: 0, headPitch: 0 };

  private blinkAt = 1.2;
  private blinkStart = -1;
  private blinkShape: Shape = CONDUCT.blinkShape;
  private lastBlink = -Infinity;
  private secondBlink = -1;
  private blinkMean: number = CONDUCT.blinkEvery.idle;
  private aside: Aside | null = null;
  private nextGlance = 2;
  private lastGaze = { x: 0, y: 0 };
  private glanceX = 0;
  private glanceY = 0;

  // The caller's voice.
  private loudAt = -Infinity;
  private talkSince = -1;
  private talkRun = 0;
  private callerTalking = false;
  private callerMean = 0;
  private peakArmed = true;
  private pauseHandled = true;
  private turnHandled = true;
  // Her voice.
  private wasSpeaking = false;
  private voiceSince = 0;
  private levelSlow = 0;
  private lastBeat = 0;
  private beat: { start: number; depth: number; length: number } | null = null;
  private quietSince = -1;
  // Nods.
  private nodQueue: number[] = [];
  private nodStart = -1;
  private lastNod = -Infinity;

  constructor(private readonly rand: () => number = Math.random) {}

  private between([min, max]: Range) {
    return min + (max - min) * this.rand();
  }

  private side() {
    return this.rand() < 0.5 ? -1 : 1;
  }

  /** A look away of `kind`, in a direction drawn from `directions`, until `until`. */
  private avert(kind: AsideKind, directions: Directions, until: number): Aside {
    const pick = this.rand();
    const side = this.side();
    const scale = kind === 'glance' ? CONDUCT.glanceHead : 1;
    const head = CONDUCT.avertHead;
    if (pick < directions.up) return { kind, x: this.rand() < 0.5 ? side : 0, y: -1, yaw: side * head.side * 0.3 * scale, pitch: -head.up * scale, until };
    if (pick < directions.up + directions.side) return { kind, x: side, y: 0, yaw: side * head.side * scale, pitch: 0, until };
    return { kind, x: this.rand() < 0.5 ? side : 0, y: 1, yaw: side * head.side * 0.3 * scale, pitch: head.down * scale, until };
  }

  /**
   * Blinks now, unless one just happened, and schedules the next spontaneous blink from here: a blink with a gaze
   * shift or a turn end replaces the next spontaneous one instead of adding to it. Intervals spread from about 0.35
   * to 1.65 times the mean.
   */
  private blink(time: number, shape: Shape = CONDUCT.blinkShape, second = false) {
    if (this.blinkStart >= 0 || (!second && time - this.lastBlink < CONDUCT.blinkGap)) return;
    this.blinkStart = time;
    this.blinkShape = shape;
    this.lastBlink = time;
    this.blinkAt = time + this.blinkMean * (0.35 + 1.3 * this.rand());
    if (!second && shape === CONDUCT.blinkShape && this.rand() < CONDUCT.doubleBlink) this.secondBlink = time + 0.34;
  }

  private nod(time: number) {
    const c = CONDUCT;
    const at = time + this.between(c.nodDelay);
    this.nodQueue.push(at);
    if (this.rand() < c.doubleNod) this.nodQueue.push(at + c.nodLength * 0.85);
    this.lastNod = at;
  }

  update(input: ConductInput): ConductOutput {
    const { time, onCall, speaking } = input;
    const c = CONDUCT;
    const mode = speaking ? 'speaking' : onCall ? 'listening' : 'idle';
    const heard = input.heard ?? 0;

    // The caller's voice: talking, a loudness peak, a pause, the end of a turn.
    if (input.heard !== null && heard > c.talkRms) {
      if (!this.callerTalking) this.talkSince = time;
      this.loudAt = time;
      this.callerTalking = true;
      this.pauseHandled = false;
      this.turnHandled = false;
      this.callerMean += (heard - this.callerMean) * (1 - Math.exp(-input.dt / 2));
      const talked = this.talkRun + (time - this.talkSince);
      const peak = heard > c.peakRms && heard > this.callerMean * c.peakRatio;
      if (peak && this.peakArmed) {
        this.peakArmed = false;
        if (!speaking && talked >= c.talkForNod && time - this.lastNod > c.nodSpacing && this.rand() < c.peakNodChance) this.nod(time);
      }
      if (heard < this.callerMean * 1.3) this.peakArmed = true;
    }
    const quiet = time - this.loudAt;
    if (this.callerTalking && quiet >= c.pause) {
      this.callerTalking = false;
      this.peakArmed = true;
      this.talkRun += this.loudAt - this.talkSince;
    }
    if (!this.callerTalking && !this.pauseHandled && quiet >= c.pause) {
      this.pauseHandled = true;
      if (!speaking && this.talkRun >= c.talkForNod && time - this.lastNod > c.nodSpacing && this.rand() < c.nodChance) this.nod(time);
      if (this.rand() < c.blinkOnCallerPause) this.blinkAt = Math.min(this.blinkAt, time + this.between(c.callerPauseBlinkDelay));
    }
    if (!this.callerTalking && !this.turnHandled && quiet >= c.turnEnd) {
      this.turnHandled = true;
      if (this.talkRun >= c.talkForTurn && !speaking) {
        this.aside = this.avert('think', c.thinkDirections, time + c.thinkMax);
        if (this.rand() < c.longBlinkOnTurnEnd) this.blink(time, c.longBlinkShape);
      }
      this.talkRun = 0;
    }

    // Her voice: thinking carries into her answer, or she looks away to take the floor; beats and phrase dips. In
    // the last seconds of her answer she looks at the caller and stays there: the turn is theirs.
    const yielding = speaking && input.voiceRemaining != null && input.voiceRemaining <= c.yieldGaze;
    if (speaking && !this.wasSpeaking) {
      this.voiceSince = time;
      if (this.aside?.kind === 'think') this.aside.until = Math.min(this.aside.until, time + this.between(c.thinkIntoSpeech));
      else if (!yielding && this.rand() < c.floorAvert) this.aside = this.avert('floor', c.floorDirections, time + this.between(c.floorFor));
      else this.aside = null;
      this.nextGlance = time + this.between(c.speakGlanceEvery);
      this.beat = { start: time, depth: c.phraseDip, length: 0.35 };
    }
    if (!speaking && this.wasSpeaking) {
      if (this.aside?.kind !== 'think') this.aside = null;
      if (time - this.voiceSince > 0.8 && this.rand() < c.blinkOnTurnEnd) this.blink(time);
      this.nextGlance = time + this.between(c.listenGlanceEvery);
    }
    this.wasSpeaking = speaking;
    if (speaking && input.level < 0.05) {
      if (this.quietSince < 0) this.quietSince = time;
    } else if (speaking) {
      // A new phrase after a gap: a small dip of the head as it starts.
      if (this.quietSince >= 0 && time - this.quietSince >= c.phraseGap && time - this.lastBeat > c.beatSpacing) {
        this.beat = { start: time, depth: c.phraseDip, length: 0.35 };
        this.lastBeat = time;
      }
      this.quietSince = -1;
    }
    this.levelSlow += (input.level - this.levelSlow) * (1 - Math.exp(-input.dt * 6));
    if (speaking && input.level - this.levelSlow > 0.18 && time - this.lastBeat > c.beatSpacing) {
      this.lastBeat = time;
      this.beat = { start: time, depth: c.beatDepth, length: 0.25 };
    }

    // Glances: off a call around the room; on a call short looks away from the viewer.
    if (this.aside && (time > this.aside.until || yielding)) this.aside = null;
    if (!this.aside && !yielding && time > this.nextGlance) {
      if (mode === 'idle') {
        this.glanceX = this.rand() < 0.6 ? 0 : this.side();
        this.glanceY = this.rand() < 0.8 ? 0 : this.side();
        this.nextGlance = time + this.between(c.idleGlanceEvery);
      } else {
        const every = mode === 'speaking' ? c.speakGlanceEvery : c.listenGlanceEvery;
        const length = mode === 'speaking' ? c.speakGlanceFor : c.listenGlanceFor;
        this.aside = this.avert('glance', c.glanceDirections, time + this.between(length));
        this.nextGlance = time + this.between(every);
      }
    }

    // Where the eyes go: a look away, else the viewer (call) or the pointer (off a call).
    let gx: number;
    let gy: number;
    if (input.eyesBusy) {
      gx = 0;
      gy = 0;
    } else if (this.aside) {
      gx = this.aside.x;
      gy = this.aside.y;
    } else if (onCall) {
      // Eye contact: on a call the viewer is the camera, not the pointer (the head still leans toward it a little).
      gx = 0;
      gy = 0;
    } else {
      gx = clamp(Math.round(input.pointerX * 1.4 + this.glanceX), -1, 1);
      gy = clamp(Math.round(-input.pointerY * 1.2 - this.glanceY), -1, 1);
    }
    if ((gx !== this.lastGaze.x || gy !== this.lastGaze.y) && this.rand() < c.blinkOnShift) this.blink(time);
    this.lastGaze = { x: gx, y: gy };
    this.out.gazeX = gx;
    this.out.gazeY = gy;

    // The head: toward the pointer off a call, mostly at the viewer on one; turned with each look away; never still.
    const towardPointer = onCall ? 0.3 : 1;
    const sway = c.idleSway;
    this.out.headYaw =
      input.pointerX * 0.45 * towardPointer +
      (this.aside?.yaw ?? 0) +
      sway * (Math.sin(time * 1.43) + 0.6 * Math.sin(time * 2.61 + 1.3) + 0.3 * Math.sin(time * 4.97 + 2.1)) / 1.9;
    this.out.headPitch =
      -input.pointerY * 0.16 * towardPointer +
      (this.aside?.pitch ?? 0) +
      sway * 0.7 * (Math.sin(time * 1.13 + 0.7) + 0.5 * Math.sin(time * 3.07 + 2.4)) / 1.5;

    // Blinks.
    this.blinkMean = c.blinkEvery[mode];
    if (time > this.blinkAt) this.blink(time);
    if (this.secondBlink >= 0 && time > this.secondBlink && this.blinkStart < 0) {
      this.secondBlink = -1;
      this.blink(time, c.blinkShape, true);
    }
    this.out.lid = input.canBlink ? this.lidAt(time) : 0;
    if (!input.canBlink) this.blinkStart = -1;

    // Nods and beats.
    if (speaking) this.nodQueue.length = 0;
    if (this.nodStart < 0 && this.nodQueue.length && time >= this.nodQueue[0]) {
      this.nodQueue.shift();
      this.nodStart = time;
    }
    let nod = 0;
    if (this.nodStart >= 0) {
      const u = (time - this.nodStart) / c.nodLength;
      if (u >= 1) this.nodStart = -1;
      else nod += c.nodDepth * Math.sin(Math.PI * u);
    }
    if (this.beat) {
      const u = (time - this.beat.start) / this.beat.length;
      if (u >= 1) this.beat = null;
      else nod += this.beat.depth * Math.sin(Math.PI * u);
    }
    this.out.nod = nod;
    return this.out;
  }

  private lidAt(time: number): number {
    if (this.blinkStart < 0) return 0;
    const { close, hold, open } = this.blinkShape;
    const t = time - this.blinkStart;
    if (t < close) return t / close;
    if (t < close + hold) return 1;
    // The lid lifts fast at first and slows as it opens.
    if (t < close + hold + open) return (1 - (t - close - hold) / open) ** 2;
    this.blinkStart = -1;
    return 0;
  }
}

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, value));
}
