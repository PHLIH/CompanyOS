/**
 * The face display's expressions, drawn pixel by pixel. A display is 20 pixels wide; a face is 14 rows:
 * rows 0–6 are the eyes, 9–12 the mouth. `#` is a lit pixel.
 */
export const FACE_COLUMNS = 20;
export const FACE_ROWS = 14;
/** Rows above this one are eyes: they follow the gaze. Rows from it down are the mouth: they stay put. */
export const MOUTH_ROW = 8;

const _ = '                    ';

interface Expression {
  /** One face, or the frames of an animated one. */
  pixels: readonly string[] | readonly (readonly string[])[];
  /** Frames per second of an animated face. */
  fps?: number;
  /** Head roll and pitch that belong to the expression, in radians. */
  roll: number;
  nod: number;
  /** Head turn away from the viewer, in radians: the cold shoulder. */
  turn?: number;
  /**
   * Seconds for the face to form, its pixels lighting in random order (default ONSET). Felt expressions take about
   * half a second; a startle and anger are fast (Schmidt 2006: smile onset 0.59 s; Krumhuber & Kappas 2005: a 0.53 s
   * onset reads as genuine, 0.13 s as put on; the eyebrow flash rises in about 0.1 s, Grammer 1988).
   */
  onset?: number;
}

/** How long a face takes to form, unless it says otherwise. */
export const ONSET = 0.45;

/** The face to show at `time` (seconds): the only one, or the animated face's current frame. */
export function framePixels(expression: Expression, time: number): readonly string[] {
  const { pixels } = expression;
  if (typeof pixels[0] === 'string') return pixels as readonly string[];
  const frames = pixels as readonly (readonly string[])[];
  return frames[Math.floor(time * (expression.fps ?? 1)) % frames.length];
}

const NEUTRAL_EYES = [
  _,
  '    ###      ###    ',
  '   #####    #####   ',
  '   #####    #####   ',
  '   #####    #####   ',
  '   #####    #####   ',
  '    ###      ###    ',
  _,
] as const;

const MAD = [
  '  ###          ###  ',
  '     ##      ##     ',
  _,
  '   ####      ####   ',
  '   #####    #####   ',
  '   #####    #####   ',
  '    ###      ###    ',
  _, _,
  '      ########      ',
  '      # #  # #      ',
  '      ########      ',
  _, _,
] as const;

export const EXPRESSIONS = {
  /** At rest. A small mouth: faces without one read as less friendly, even "creepy" (Kalegina et al. 2018). */
  neutral: {
    roll: 0,
    nod: 0,
    pixels: [
      _,
      '    ###      ###    ',
      '   #####    #####   ',
      '   #####    #####   ',
      '   #####    #####   ',
      '   #####    #####   ',
      '    ###      ###    ',
      _, _, _, _,
      '        ####        ',
      _, _,
    ],
  },
  happy: {
    roll: 0.04,
    nod: -0.03,
    pixels: [
      _, _,
      '    ###      ###    ',
      '   #####    #####   ',
      '   ## ##    ## ##   ',
      '   #   #    #   #   ',
      _, _, _, _,
      '      #      #      ',
      '       ######       ',
      _, _,
    ],
  },
  curious: {
    roll: 0.15,
    nod: -0.02,
    pixels: [
      '             ###    ',
      '            #####   ',
      '    ###     #####   ',
      '   #####    #####   ',
      '   #####    #####   ',
      '    ###     #####   ',
      '             ###    ',
      _, _, _, _,
      '         ###        ',
      _, _,
    ],
  },
  /** Working something out: lids half down, the eyes glance up to one side, then the other. */
  thinking: {
    roll: -0.07,
    nod: -0.06,
    fps: 0.8,
    pixels: [
      [
        _,
        '  #####    #####    ',
        '  #####    #####    ',
        '  #####    #####    ',
        '   ###      ###     ',
        _, _, _, _, _,
        '          ####      ',
        _, _, _,
      ],
      [
        _,
        '    #####    #####  ',
        '    #####    #####  ',
        '    #####    #####  ',
        '     ###      ###   ',
        _, _, _, _, _,
        '      ####          ',
        _, _, _,
      ],
    ],
  },
  /** Taking it in: a small level meter under the eyes moves, the way a phone shows it hears you. */
  listening: {
    roll: 0.06,
    nod: 0.03,
    fps: 4,
    pixels: [
      [...NEUTRAL_EYES, _, _, _, '          #         ', '        # # #       ', _],
      [...NEUTRAL_EYES, _, _, _, '        #   #       ', '        # # #       ', _],
      [...NEUTRAL_EYES, _, _, '          #         ', '          #         ', '        # # #       ', _],
      [...NEUTRAL_EYES, _, _, _, _, '        # # #       ', _],
    ],
  },
  surprised: {
    roll: 0,
    nod: -0.06,
    onset: 0.12,
    pixels: [
      '    ###      ###    ',
      '   #####    #####   ',
      '   #####    #####   ',
      '   #####    #####   ',
      '   #####    #####   ',
      '   #####    #####   ',
      '    ###      ###    ',
      _, _,
      '        ####        ',
      '       #    #       ',
      '       #    #       ',
      '        ####        ',
      _,
    ],
  },
  sad: {
    roll: -0.05,
    nod: 0.12,
    pixels: [
      _, _,
      '      ##    ##      ',
      '    ####    ####    ',
      '   #####    #####   ',
      '   #####    #####   ',
      '    ###      ###    ',
      _, _, _,
      '       ######       ',
      '      #      #      ',
      _, _,
    ],
  },
  stern: {
    roll: 0,
    nod: 0.05,
    pixels: [
      _, _,
      '   ##          ##   ',
      '   ####      ####   ',
      '   #####    #####   ',
      '   #####    #####   ',
      '    ###      ###    ',
      _, _, _, _,
      '       ######       ',
      _, _,
    ],
  },
  /** Pushed too far: brows down at the centre, teeth set, and every so often the brows twitch lower. */
  mad: {
    roll: 0,
    nod: 0.07,
    turn: 0.14,
    onset: 0.25,
    fps: 4,
    pixels: [
      MAD,
      MAD,
      MAD,
      [
        _,
        '  ###          ###  ',
        '     ##      ##     ',
        '   ####      ####   ',
        '   #####    #####   ',
        '   #####    #####   ',
        '    ###      ###    ',
        ...MAD.slice(7),
      ],
    ],
  },
  /** Asleep: eyes shut, and a small "z" drifts up. */
  sleepy: {
    roll: -0.1,
    nod: 0.16,
    onset: 0.6,
    fps: 1.2,
    pixels: [
      [_, _, '               ###  ', '                #   ', '               ###  ', '   #####    #####   ', _, _, _, _, _, _, _, _],
      ['               ###  ', '                #   ', '               ###  ', _, _, '   #####    #####   ', _, _, _, _, _, _, _, _],
    ],
  },
  /** Delighted: heart eyes. */
  love: {
    roll: 0.05,
    nod: -0.04,
    pixels: [
      _,
      '    # #      # #    ',
      '   #####    #####   ',
      '   #####    #####   ',
      '    ###      ###    ',
      '     #        #     ',
      _, _, _, _,
      '      #      #      ',
      '       ######       ',
      _, _,
    ],
  },
  /** In on the joke. */
  wink: {
    roll: 0.09,
    nod: -0.02,
    pixels: [
      _,
      '             ###    ',
      '            #####   ',
      '    ###     #####   ',
      '   #   #    #####   ',
      '            #####   ',
      '             ###    ',
      _, _, _,
      '          ##        ',
      '      #####         ',
      _, _,
    ],
  },
  /** The call dropped: crossed-out eyes. */
  dead: {
    roll: -0.12,
    nod: 0.1,
    pixels: [
      _,
      '   #   #    #   #   ',
      '    # #      # #    ',
      '     #        #     ',
      '    # #      # #    ',
      '   #   #    #   #   ',
      _, _, _, _, _,
      '       ######       ',
      _, _,
    ],
  },
  /** Connecting: loading dots march across. */
  connecting: {
    roll: 0,
    nod: 0,
    onset: 0.2,
    fps: 3,
    pixels: [
      [_, _, _, '     ##             ', '     ##             ', _, _, _, _, _, _, _, _, _],
      [_, _, _, '     ##   ##        ', '     ##   ##        ', _, _, _, _, _, _, _, _, _],
      [_, _, _, '     ##   ##   ##   ', '     ##   ##   ##   ', _, _, _, _, _, _, _, _, _],
      [_, _, _, _, _, _, _, _, _, _, _, _, _, _],
    ],
  },
  /** Worried for you: brows lifted at the middle, a small unsure mouth. Bad news, or frustration in your voice. */
  concerned: {
    roll: -0.06,
    nod: 0.05,
    pixels: [
      '      ##    ##      ',
      '   ###        ###   ',
      _,
      '    ###      ###    ',
      '   #####    #####   ',
      '   #####    #####   ',
      '    ###      ###    ',
      _, _, _,
      '        ###         ',
      '           ##       ',
      _, _,
    ],
  },
  /** Thrilled for you: star eyes that twinkle, and a wide open grin. Good news. */
  excited: {
    roll: 0.03,
    nod: -0.07,
    fps: 3,
    pixels: [
      [
        '  #              #  ',
        '     #        #     ',
        '    ###      ###    ',
        '   #####    #####   ',
        '    ###      ###    ',
        '    # #      # #    ',
        _, _, _,
        '      ########      ',
        '      #      #      ',
        '       #    #       ',
        '        ####        ',
        _,
      ],
      [
        _,
        '     #        #     ',
        '    ###      ###    ',
        '   #####    #####   ',
        '    ###      ###    ',
        '    # #      # #    ',
        ' #                # ',
        _, _,
        '      ########      ',
        '      #      #      ',
        '       #    #       ',
        '        ####        ',
        _,
      ],
    ],
  },
} as const satisfies Record<string, Expression>;

export type ExpressionName = keyof typeof EXPRESSIONS;

/** Her expression in words, for the figure's accessible name ("Kortix humanoid, looking concerned"). */
export const EXPRESSION_WORDS: Record<ExpressionName, string> = {
  neutral: 'calm',
  happy: 'happy',
  curious: 'curious',
  thinking: 'thinking',
  listening: 'listening',
  surprised: 'surprised',
  sad: 'sad',
  stern: 'stern',
  mad: 'angry',
  sleepy: 'asleep',
  love: 'delighted',
  wink: 'winking',
  dead: 'disconnected',
  connecting: 'connecting',
  concerned: 'concerned',
  excited: 'excited',
};

/** Keys 1–9, then 0, then q w e r t y, in this order. */
export const EXPRESSION_KEYS = Object.keys(EXPRESSIONS) as ExpressionName[];
export const EXPRESSION_KEYBOARD = '1234567890qwerty';

/** Faces that blink would spoil: closed, crossed out, or not eyes at all. */
export const NO_BLINK: ReadonlySet<ExpressionName> = new Set(['sleepy', 'dead', 'connecting', 'love', 'excited']);

/**
 * The listening meter's three bars, two pixels wide, centred under the eyes (columns 6–7, 9–10, 12–13), standing on
 * row 12. Each is 1 to 4 pixels tall.
 */
export const METER_BARS = [6, 9, 12] as const;
export const METER_FLOOR = 12;

/** Bar height, 1–4, for a microphone level (RMS): below −40 dBFS (room noise) is 1, −28 dBFS and up (speech) 3–4. */
export function meterHeight(rms: number): number {
  const db = 20 * Math.log10(Math.max(rms, 1e-6));
  return 1 + Math.max(0, Math.min(3, Math.floor(((db + 46) / 24) * 4)));
}

/**
 * The mouth while speaking, by the shape the sound calls for (lipsync.ts), rows 8–13. X closed, B teeth (EE, S),
 * C mid-open, D wide, O round, U pucker.
 */
export const VISEME_MOUTHS = {
  X: [_, _, _, '       ######       ', _, _],
  B: [_, _, '     ##########     ', '      ########      ', _, _],
  C: [_, '       ######       ', '      #      #      ', '       ######       ', _, _],
  D: [_, '      ########      ', '      #      #      ', '      #      #      ', '       ######       ', _],
  O: [_, '        ####        ', '       #    #       ', '       #    #       ', '        ####        ', _],
  U: [_, _, '         ##         ', '        #  #        ', '         ##         ', _],
} as const;

/** The mouth while speaking without a spectrum (held Space), from closed to wide open, by the voice level. */
export const SPEAKING_MOUTHS = [
  [_, _, _, '       ######       ', _, _],
  [_, _, '       ######       ', '       ######       ', _, _],
  [_, _, '        ####        ', '       #    #       ', '        ####        ', _],
  [_, '        ####        ', '       #    #       ', '       #    #       ', '        ####        ', _],
] as const;
