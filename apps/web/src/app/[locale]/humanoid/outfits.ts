import * as THREE from 'three';

import { WIRE_FRAGMENT, WIRE_VERTEX, type wireUniforms } from './wireframe';

/** Body parts, as the figure file numbers them (scripts/humanoid/build-figure.py, `ZONES`). */
const Zone = {
  torso: 1,
  clavicle: 2,
  shoulder: 3,
  upperArm: 4,
  elbow: 5,
  forearm: 6,
  wrist: 7,
  hand: 8,
  waist: 9,
  hip: 10,
  thigh: 11,
} as const;
const ZONE_COUNT = 13;

/** A fabric: its colour and how rough it is. Slot 0 of an outfit is always the bare clay. */
type Fabric = readonly [color: number, roughness: number];

interface Outfit {
  label: string;
  /** Up to three fabrics; zones name them by slot, 1–3. */
  fabrics: readonly Fabric[];
  zones: Partial<Record<keyof typeof Zone, 1 | 2 | 3>>;
  /** The neck, from `neckline` up to `neckTop` (metres), takes this slot: a collar or a turtleneck. */
  neck?: { slot: 1 | 2 | 3; top: number };
  /** Short sleeves end at this height (metres); without it a covered upper arm is covered to the elbow. */
  sleeveEnd?: number;
  /**
   * What shows at the front of the torso: `v`, a jacket's opening down to `bottom` (metres), or `open`,
   * an unbuttoned jacket's band of `halfWidth` (metres). Either shows the fabric in `slot` beneath.
   */
  front?: { kind: 'v'; slot: 1 | 2 | 3; bottom: number } | { kind: 'open'; slot: 1 | 2 | 3; halfWidth: number };
}

/** Where a crew neckline sits on this figure, in metres: the base of the neck. */
const NECKLINE = 1.378;
const LONG_TOP = { torso: 1, clavicle: 1, shoulder: 1, upperArm: 1, elbow: 1, forearm: 1, waist: 1 } as const;
const SHORT_TOP = { torso: 1, clavicle: 1, shoulder: 1, upperArm: 1, waist: 1 } as const;
/** Half the width of a V-neck at the neckline, in metres. */
const V_HALF_WIDTH = 0.05;
const TROUSERS = { hip: 2, thigh: 2 } as const;

/** One outfit per job. The figure starts with none: the bare model, its construction grid showing. */
export const JOBS = {
  none: { label: 'None', fabrics: [], zones: {} },
  engineer: {
    label: 'Engineer',
    fabrics: [[0x3a3f47, 0.92], [0x151517, 0.78]],
    // Sleeves pushed up past the elbow: hands-on.
    zones: { ...SHORT_TOP, ...TROUSERS },
  },
  designer: {
    label: 'Designer',
    fabrics: [[0x18181a, 0.95], [0xb3ab9d, 0.88]],
    zones: { ...SHORT_TOP, ...TROUSERS },
    sleeveEnd: 1.185,
  },
  sales: {
    label: 'Sales',
    fabrics: [[0x1e2637, 0.62], [0xf0eee9, 0.55]],
    zones: { ...LONG_TOP, hip: 1, thigh: 1 },
    neck: { slot: 2, top: 1.418 },
    front: { kind: 'v', slot: 2, bottom: 1.24 },
  },
  support: {
    label: 'Support',
    fabrics: [[0x8d8984, 0.98], [0x29292c, 0.82]],
    zones: { ...LONG_TOP, ...TROUSERS },
  },
  finance: {
    label: 'Finance',
    fabrics: [[0x4b4d51, 0.7], [0x121214, 0.86]],
    zones: { ...LONG_TOP, hip: 1, thigh: 1 },
    neck: { slot: 2, top: 1.472 },
    front: { kind: 'open', slot: 2, halfWidth: 0.034 },
  },
} as const satisfies Record<string, Outfit>;

export type Job = keyof typeof JOBS;
export const JOB_KEYS = Object.keys(JOBS) as Job[];

/** How long the fabric takes to knit from neck to thigh, in seconds. */
const DRESS_SECONDS = 1.9;

interface OutfitUniforms {
  zones: { value: Float32Array };
  fabrics: { value: THREE.Vector4[] };
  /** x: neckline, y: neck top, z: sleeve end, w: neck slot. */
  cuts: { value: THREE.Vector4 };
  /** x: 0 none, 1 V, 2 open; y: the slot beneath; z: the V's bottom or the band's half width; w: the V's slope. */
  front: { value: THREE.Vector4 };
}

function outfitUniforms(): OutfitUniforms {
  return {
    zones: { value: new Float32Array(ZONE_COUNT) },
    fabrics: { value: [0, 1, 2, 3].map(() => new THREE.Vector4()) },
    cuts: { value: new THREE.Vector4(NECKLINE, NECKLINE, -1, 0) },
    front: { value: new THREE.Vector4() },
  };
}

function write(target: OutfitUniforms, outfit: Outfit) {
  target.zones.value.fill(0);
  for (const [zone, slot] of Object.entries(outfit.zones)) target.zones.value[Zone[zone as keyof typeof Zone]] = slot;
  const color = new THREE.Color();
  outfit.fabrics.forEach(([hex, roughness], i) => {
    color.setHex(hex);
    target.fabrics.value[i + 1].set(color.r, color.g, color.b, roughness);
  });
  target.cuts.value.set(NECKLINE, outfit.neck?.top ?? NECKLINE, outfit.sleeveEnd ?? -1, outfit.neck?.slot ?? 0);
  const front = outfit.front;
  if (!front) target.front.value.set(0, 0, 0, 0);
  else if (front.kind === 'v') target.front.value.set(1, front.slot, front.bottom, V_HALF_WIDTH / (NECKLINE - front.bottom));
  else target.front.value.set(2, front.slot, front.halfWidth, 0);
}

const VERTEX = /* glsl */ `
attribute float aZone;
attribute float aQuad;
uniform float uPivotY;
varying float vZone;
varying float vQuad;
varying vec3 vModel;
`;

const FRAGMENT_HEAD = /* glsl */ `
varying float vZone;
varying float vQuad;
varying vec3 vModel;
uniform float uFromZones[${ZONE_COUNT}];
uniform vec4 uFromFabrics[4];
uniform vec4 uFromCuts;
uniform vec4 uFromFront;
uniform float uToZones[${ZONE_COUNT}];
uniform vec4 uToFabrics[4];
uniform vec4 uToCuts;
uniform vec4 uToFront;
uniform float uProgress;

// The knit runs from the top of the neck to the thighs; each quad starts a little early or late.
const float SWEEP_TOP = 1.5;
const float SWEEP_BOTTOM = 0.5;
const float JITTER = 0.35;

/** Signed distance to the edge of the torso's front opening: negative inside it. */
float outfitFront(vec4 front) {
  float x = abs(vModel.x);
  if (front.x > 1.5) return x - front.z;
  if (front.x > 0.5) return max(x - (vModel.y - front.z) * front.w, front.z - vModel.y);
  return 1.0;
}

bool outfitFrontZone(int zone) {
  return (zone == ${Zone.torso} || zone == ${Zone.waist}) && vModel.z > 0.0;
}

float outfitSlot(int zone, float zones[${ZONE_COUNT}], vec4 cuts, vec4 front) {
  float slot = zones[zone];
  if (zone == ${Zone.torso} && vModel.y > cuts.x) slot = vModel.y < cuts.y ? cuts.w : 0.0;
  else if (outfitFrontZone(zone) && slot > 0.0 && outfitFront(front) < 0.0) slot = front.y;
  if (zone == ${Zone.upperArm} && vModel.y < cuts.z) slot = 0.0;
  return slot;
}

/** An ink line along a cut that changes fabric: the hem of a sleeve, the edge of a collar. */
float outfitHem(int zone, float zones[${ZONE_COUNT}], vec4 cuts, vec4 front) {
  float line = 0.0;
  float y = vModel.y;
  float w = fwidth(y) * 1.4 + 1e-5;
  if (outfitFrontZone(zone) && zones[zone] > 0.0 && front.x > 0.5 && y < cuts.x) {
    float edge = outfitFront(front);
    line = max(line, 1.0 - smoothstep(0.0, fwidth(edge) * 1.4 + 1e-5, abs(edge)));
  }
  if (zone == ${Zone.torso} && zones[zone] != cuts.w) line = max(line, 1.0 - smoothstep(0.0, w, abs(y - cuts.x)));
  if (zone == ${Zone.torso} && cuts.w > 0.0) line = max(line, 1.0 - smoothstep(0.0, w, abs(y - cuts.y)));
  if (zone == ${Zone.upperArm} && cuts.z > 0.0 && zones[zone] > 0.0) line = max(line, 1.0 - smoothstep(0.0, w, abs(y - cuts.z)));
  return line;
}
`;

const FRAGMENT_COLOR = /* glsl */ `
int zone = int(vZone + 0.5);
float fromSlot = outfitSlot(zone, uFromZones, uFromCuts, uFromFront);
float toSlot = outfitSlot(zone, uToZones, uToCuts, uToFront);
float sweep = clamp((SWEEP_TOP - vModel.y) / (SWEEP_TOP - SWEEP_BOTTOM), 0.0, 1.0);
float knit = uProgress * (1.0 + JITTER) - sweep - vQuad * JITTER;
float reveal = clamp(knit / 0.04, 0.0, 1.0);
// Just ahead of the fabric, the grid draws dark: the pattern is laid out before it is filled.
float ahead = (1.0 - clamp(abs(knit + 0.05) / 0.06, 0.0, 1.0)) * step(uProgress, 0.999);
vec4 fromFabric = fromSlot < 0.5 ? vec4(diffuseColor.rgb, -1.0) : uFromFabrics[int(fromSlot)];
vec4 toFabric = toSlot < 0.5 ? vec4(diffuseColor.rgb, -1.0) : uToFabrics[int(toSlot)];
vec3 surface = mix(fromFabric.rgb, toFabric.rgb, reveal);
float fromGrid = fromSlot < 0.5 ? 1.0 : 0.16;
float toGrid = toSlot < 0.5 ? 1.0 : 0.16;
float grid = max(mix(fromGrid, toGrid, reveal), ahead);
// On clay the grid is graphite; on fabric it is the fabric's own colour, darker, like stitching.
vec3 gridColor = mix(fromSlot < 0.5 ? uWireColor : fromFabric.rgb * 0.55, toSlot < 0.5 ? uWireColor : toFabric.rgb * 0.55, reveal);
diffuseColor.rgb = mix(surface, gridColor, wireLine() * uWireStrength * grid);
float hem = mix(outfitHem(zone, uFromZones, uFromCuts, uFromFront), outfitHem(zone, uToZones, uToCuts, uToFront), reveal);
diffuseColor.rgb *= 1.0 - 0.75 * hem;
float fabricRoughness = mix(fromFabric.a, toFabric.a, reveal);
float fabricAmount = mix(step(0.5, fromSlot), step(0.5, toSlot), reveal);
`;

/**
 * The figure's wardrobe: which outfit it wears, which it is changing into, and how far the change has run.
 * One instance drives every body material, so the whole figure changes as one.
 */
export class Wardrobe {
  private readonly from = outfitUniforms();
  private readonly to = outfitUniforms();
  private readonly progress = { value: 1 };
  private job: Job = 'none';
  private startedAt = 0;

  /** The materials of the body parts. `pivotY` puts each part's local heights back into the figure's. */
  material(clay: THREE.MeshPhysicalMaterialParameters, wire: ReturnType<typeof wireUniforms>, pivotY: number) {
    const material = new THREE.MeshPhysicalMaterial(clay);
    material.onBeforeCompile = (shader) => {
      Object.assign(shader.uniforms, wire, {
        uFromZones: this.from.zones,
        uFromFabrics: this.from.fabrics,
        uFromCuts: this.from.cuts,
        uFromFront: this.from.front,
        uToZones: this.to.zones,
        uToFabrics: this.to.fabrics,
        uToCuts: this.to.cuts,
        uToFront: this.to.front,
        uProgress: this.progress,
        uPivotY: { value: pivotY },
      });
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', `#include <common>\n${WIRE_VERTEX.head}\n${VERTEX}`)
        .replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>\n${WIRE_VERTEX.body}\nvZone = aZone;\nvQuad = aQuad;\nvModel = position + vec3(0.0, uPivotY, 0.0);`,
        );
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', `#include <common>\n${WIRE_FRAGMENT.head}\n${FRAGMENT_HEAD}`)
        .replace('#include <color_fragment>', `#include <color_fragment>\n${FRAGMENT_COLOR}`)
        .replace(
          '#include <roughnessmap_fragment>',
          '#include <roughnessmap_fragment>\nroughnessFactor = mix(roughnessFactor, max(fabricRoughness, 0.0), fabricAmount);',
        );
    };
    return material;
  }

  /** Starts changing into `job`'s outfit at `time`. A change still running finishes at once, so changes never stack. */
  /** Starts the change to `job`'s outfit at `time`; false when she already wears it. */
  wear(job: Job, time: number): boolean {
    if (job === this.job) return false;
    write(this.from, JOBS[this.job]);
    write(this.to, JOBS[job]);
    this.job = job;
    this.startedAt = time;
    this.progress.value = 0;
    return true;
  }

  /**
   * How far the change has run at `time`, 0..1. It runs on the clock, not on frames: a slow device
   * shows fewer steps of it, but it still ends on time.
   */
  update(time: number): number {
    this.progress.value = Math.min(1, Math.max(0, (time - this.startedAt) / DRESS_SECONDS));
    return this.progress.value;
  }

  get dressed() {
    return this.job !== 'none';
  }
}
