import * as THREE from 'three';

import {
  EXPRESSIONS,
  type ExpressionName,
  FACE_COLUMNS,
  FACE_ROWS,
  framePixels,
  METER_BARS,
  METER_FLOOR,
  meterHeight,
  MOUTH_ROW,
  NO_BLINK,
  ONSET,
  SPEAKING_MOUTHS,
  VISEME_MOUTHS,
} from './expressions';
import type { Viseme } from './lipsync';
import { WIRE_FRAGMENT, WIRE_VERTEX, wireUniforms } from './wireframe';

// Head-local metres: the origin is the base of the egg, +z is the front. The face plate is a squircle
// on the front of the egg; its edge is the cut line between the clay shell and the glass.
const FRAGMENT_HEAD = /* glsl */ `
varying vec3 vHead;
uniform sampler2D uFace;
uniform float uPower;

const vec2 FACE_CENTER = vec2(0.0, 0.094);
const vec2 FACE_RADIUS = vec2(0.047, 0.054);
// The display's pixel pitch, in metres: coarse enough that an expression is drawn in visible pixels.
const float PITCH = 0.0046;

float facePlate(vec2 p) {
  vec2 q = abs(p - FACE_CENTER) / FACE_RADIUS;
  return (pow(pow(q.x, 3.2) + pow(q.y, 3.2), 1.0 / 3.2) - 1.0) * FACE_RADIUS.x;
}
`;

const FRAGMENT_COLOR = /* glsl */ `
float plate = facePlate(vHead.xy);
float front = smoothstep(0.015, 0.03, vHead.z);
float plateWidth = fwidth(plate) + 1e-6;
float inPlate = (1.0 - smoothstep(-plateWidth, plateWidth, plate)) * front;
// The cut line: a groove just inside the plate's edge.
float groove = (1.0 - smoothstep(0.0, 0.0007 + plateWidth, abs(plate + 0.0004))) * front;
diffuseColor.rgb = mix(diffuseColor.rgb, uWireColor, wireLine() * uWireStrength * (1.0 - inPlate));
diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.008), inPlate);
diffuseColor.rgb *= 1.0 - 0.85 * groove;
// Face row 0 is centred 5.5 pixels above the plate's centre; column 0 starts 10 pixels left of it.
vec2 local = (vHead.xy - FACE_CENTER) / PITCH;
ivec2 cell = ivec2(int(floor(local.x)) + ${FACE_COLUMNS / 2}, 5 - int(floor(local.y)));
bool onFace = cell.x >= 0 && cell.x < ${FACE_COLUMNS} && cell.y >= 0 && cell.y < ${FACE_ROWS};
float lit = onFace ? texelFetch(uFace, cell, 0).r : 0.0;
vec2 inCell = abs(fract(local) - 0.5);
// A slightly rounded square per pixel, with a dark gap between them: an LED matrix, not a blur.
float square = length(max(inCell - 0.34, 0.0)) + min(max(inCell.x, inCell.y) - 0.34, 0.0) - 0.07;
float squareWidth = fwidth(square) + 1e-6;
float pixel = 1.0 - smoothstep(-squareWidth, squareWidth, square);
// Unlit pixels stay barely visible: the display is there even when it says nothing.
float glow = pixel * mix(0.004, 1.0, lit) * inPlate;
`;

const CELLS = FACE_COLUMNS * FACE_ROWS;

/** One step of a face sequence: an expression held for `seconds`. */
export interface FaceBeat {
  expression: ExpressionName;
  seconds: number;
}

/** The head: the clay shell with its grid, a cut line, and a pixel display behind black glass. */
export class Face {
  readonly material: THREE.MeshPhysicalMaterial;
  /** Head roll, pitch and turn of the current expression, already smoothed. */
  roll = 0;
  nod = 0;
  turn = 0;

  private readonly data = new Uint8Array(CELLS);
  private readonly texture = new THREE.DataTexture(this.data, FACE_COLUMNS, FACE_ROWS, THREE.RedFormat);
  private readonly target = new Float32Array(CELLS);
  private readonly value = new Float32Array(CELLS);
  /** When each pixel may start to change: a change crosses the display in a random order, not all at once. */
  private readonly startAt = new Float32Array(CELLS);
  /** The eye rows of the frame being drawn, after the gaze shift: blinks squash these. */
  private readonly eyes: boolean[] = new Array(MOUTH_ROW * FACE_COLUMNS).fill(false);
  private expression: ExpressionName = 'neutral';
  /** Expressions shown over the chosen one, each until its time: reactions, not a mood. */
  private flashes: { expression: ExpressionName; until: number }[] = [];
  private pending: FaceBeat[] | null = null;
  private shown: ExpressionName | null = null;
  /** Her own feeling on a call, set every frame: over the chosen expression, under a flash. */
  private felt: ExpressionName | null = null;
  /** The caller's voice level for the meter: fast up, slower down; `meterSlow` lags it for the side bars. */
  private meter = 0;
  private meterSlow = 0;
  private shownAt = 0;

  constructor(clay: THREE.MeshPhysicalMaterialParameters, wire: ReturnType<typeof wireUniforms>) {
    this.texture.magFilter = THREE.NearestFilter;
    this.texture.minFilter = THREE.NearestFilter;
    this.texture.needsUpdate = true;
    const uniforms = { uFace: { value: this.texture }, uPower: { value: 1.7 } };
    this.material = new THREE.MeshPhysicalMaterial(clay);
    this.material.onBeforeCompile = (shader) => {
      Object.assign(shader.uniforms, uniforms, wire);
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', `#include <common>\n${WIRE_VERTEX.head}\nvarying vec3 vHead;`)
        .replace('#include <begin_vertex>', `#include <begin_vertex>\n${WIRE_VERTEX.body}\nvHead = position;`);
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', `#include <common>\n${WIRE_FRAGMENT.head}\n${FRAGMENT_HEAD}`)
        .replace('#include <color_fragment>', `#include <color_fragment>\n${FRAGMENT_COLOR}`)
        .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = mix(roughnessFactor, 0.16, inPlate);')
        .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance += vec3(1.0, 0.985, 0.96) * uPower * glow;');
    };
  }

  set(expression: ExpressionName) {
    this.expression = expression;
  }

  /** Shows `expression` over the mood until `until` (scene seconds), replacing any reaction on show. */
  flash(expression: ExpressionName, until: number) {
    this.flashes = [{ expression, until }];
  }

  /** Shows `expression` over the mood for `seconds`, from the next frame: for callers without the scene's clock. */
  react(expression: ExpressionName, seconds: number) {
    this.pending = [{ expression, seconds }];
  }

  /** Shows the beats one after another over the mood, from the next frame. */
  sequence(beats: FaceBeat[]) {
    this.pending = beats;
  }

  /** The expression on the display now (the moment it starts to dissolve in), or null before the first frame. */
  get showing(): ExpressionName | null {
    return this.shown;
  }

  /** Her feeling this frame (mood.ts), or null to show the chosen expression. */
  feel(expression: ExpressionName | null) {
    this.felt = expression;
  }

  /** The expression the next update draws, before blinks: a reaction, else her feeling, else the chosen one. */
  current(time: number): ExpressionName {
    if (this.pending) {
      let at = time;
      this.flashes = this.pending.map(({ expression, seconds }) => ({ expression, until: (at += seconds) }));
      this.pending = null;
    }
    while (this.flashes.length && time >= this.flashes[0].until) this.flashes.shift();
    return this.flashes[0]?.expression ?? this.felt ?? this.expression;
  }

  dispose() {
    this.texture.dispose();
    this.material.dispose();
  }

  /**
   * Draws the display. `gazeX`/`gazeY` shift the eyes in whole pixels (+y down) and `lid` closes them (0 open, 1 shut),
   * both from conduct.ts. `level` is her voice level in 0..1 while speaking, `viseme` the mouth shape its sound calls
   * for (lipsync.ts; null without a spectrum: the level picks the mouth). `heard` is the caller's microphone level
   * (RMS) on a call, null otherwise: while she listens, the meter under her eyes shows it.
   */
  update(
    time: number,
    dt: number,
    gazeX: number,
    gazeY: number,
    lid: number,
    level: number,
    speaking: boolean,
    heard: number | null = null,
    viseme: Viseme | null = null,
  ) {
    const name = this.current(time);
    const look = EXPRESSIONS[name];
    const heardNow = heard ?? 0;
    this.meter = heardNow > this.meter ? heardNow : this.meter * Math.exp(-dt * 7);
    this.meterSlow += (this.meter - this.meterSlow) * (1 - Math.exp(-dt * 9));
    const metered = name === 'listening' && heard !== null && !speaking;
    const onset = 'onset' in look ? look.onset : ONSET;
    if (name !== this.shown) {
      this.shown = name;
      this.shownAt = time;
      for (let i = 0; i < CELLS; i++) this.startAt[i] = time + Math.random() * onset;
    }
    const pixels = framePixels(look, time);
    const mouth = !speaking ? null : viseme ? VISEME_MOUTHS[viseme] : SPEAKING_MOUTHS[Math.min(3, Math.floor(level * 4))];

    for (let row = 0; row < MOUTH_ROW; row++) {
      for (let column = 0; column < FACE_COLUMNS; column++) {
        const r = row - gazeY;
        const c = column - gazeX;
        this.eyes[row * FACE_COLUMNS + column] = r >= 0 && r < MOUTH_ROW && pixels[r]?.[c] === '#';
      }
    }
    const blinking = lid > 0.05;
    if (blinking) squashEyes(this.eyes, lid);
    for (let row = 0; row < FACE_ROWS; row++) {
      for (let column = 0; column < FACE_COLUMNS; column++) {
        let on: boolean;
        if (row < MOUTH_ROW) on = this.eyes[row * FACE_COLUMNS + column];
        else if (metered) on = this.meterPixel(row, column);
        else on = (mouth ? mouth[row - MOUTH_ROW] : pixels[row])?.[column] === '#';
        this.target[row * FACE_COLUMNS + column] = on ? 1 : 0;
      }
    }

    let changed = false;
    // A new expression forms pixel by pixel over its onset. After that a blink, a gaze shift, a speaking mouth, the
    // meter and the frames of an animated face switch at once: they are motion, not a change of mind.
    const settled = time > this.shownAt + onset;
    const instant = blinking || speaking || settled;
    const fade = 1 - Math.exp(-dt * 40);
    for (let i = 0; i < CELLS; i++) {
      const goal = this.target[i];
      if (this.value[i] === goal) continue;
      if (!instant && time < this.startAt[i]) continue;
      this.value[i] = instant || Math.abs(goal - this.value[i]) < 0.02 ? goal : this.value[i] + (goal - this.value[i]) * fade;
      const byte = Math.round(this.value[i] * 255);
      if (byte !== this.data[i]) {
        this.data[i] = byte;
        changed = true;
      }
    }
    if (changed) this.texture.needsUpdate = true;

    const k = 1 - Math.exp(-dt * 4.8);
    this.roll += (look.roll - this.roll) * k;
    this.nod += (look.nod - this.nod) * k;
    this.turn += (('turn' in look ? look.turn : 0) - this.turn) * (1 - Math.exp(-dt * 2.4));
  }

  /** The meter's pixel at `row`, `column`: the middle bar is the caller's voice now, the sides a beat behind. */
  private meterPixel(row: number, column: number): boolean {
    const bar = METER_BARS.findIndex((left) => column === left || column === left + 1);
    if (bar < 0 || row > METER_FLOOR) return false;
    const height = meterHeight(bar === 1 ? this.meter : this.meterSlow);
    return row > METER_FLOOR - height;
  }
}

/** Whether the face allows a blink: not closed, crossed out, hearts or stars. */
export function canBlink(expression: ExpressionName): boolean {
  return !NO_BLINK.has(expression);
}

/**
 * Closes the eyes in `eyes` (eye rows, row-major) by `lid` (0..1), in place, whatever their shape. Each eye (left and
 * right half) squashes toward a line 60% of the way down; brows (lit rows above a blank row) stay where they are. At
 * full closure each eye is one row, as wide as the eye.
 */
export function squashEyes(eyes: boolean[], lid: number) {
  const half = FACE_COLUMNS / 2;
  for (const from of [0, half]) {
    const rows: number[] = [];
    for (let row = 0; row < MOUTH_ROW; row++) {
      for (let column = from; column < from + half; column++) {
        if (eyes[row * FACE_COLUMNS + column]) {
          rows.push(row);
          break;
        }
      }
    }
    if (!rows.length) continue;
    // The eye is the last run of lit rows; anything above a gap is a brow.
    let top = rows[rows.length - 1];
    while (rows.includes(top - 1)) top--;
    const bottom = rows[rows.length - 1];
    const centre = top + (bottom - top) * 0.6;
    const keep = ((bottom - top + 1) / 2) * (1 - lid);
    const line = Math.round(centre);
    const columns = new Set<number>();
    for (let row = top; row <= bottom; row++) {
      for (let column = from; column < from + half; column++) {
        const i = row * FACE_COLUMNS + column;
        if (!eyes[i]) continue;
        columns.add(column);
        if (lid >= 0.85 || Math.abs(row - centre) > keep) eyes[i] = false;
      }
    }
    if (lid >= 0.85) for (const column of columns) eyes[line * FACE_COLUMNS + column] = true;
  }
}
