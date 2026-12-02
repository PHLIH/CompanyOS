import * as THREE from 'three';

import { Conduct } from './conduct';
import type { ExpressionName } from './expressions';
import type { Viseme } from './lipsync';
import { canBlink, Face } from './face';
import { type Job, Wardrobe } from './outfits';
import { withQuadEdges, wireUniforms } from './wireframe';

/**
 * Pivots of the doll's rigid parts, in metres (scripts/humanoid/build-figure.py prints them):
 * the head turns at the base of the egg, the upper body sways from the waist joint.
 */
const PIVOTS = {
  head: new THREE.Vector3(0, 1.408, 0),
  upper: new THREE.Vector3(0, 1.169, 0),
  lower: new THREE.Vector3(0, 0, 0),
} as const;
type Part = keyof typeof PIVOTS;

/** Faces that move their own eyes or have none to aim: no gaze on top of them. */
const EYES_BUSY: ReadonlySet<ExpressionName> = new Set(['thinking', 'connecting', 'sleepy', 'dead']);

const CLAY: THREE.MeshPhysicalMaterialParameters = { color: 0xe7e5e0, roughness: 0.62, sheen: 0.4, sheenRoughness: 0.6, sheenColor: 0xffffff };
/** The outline is drawn from the back faces pushed out along their normals: an ink line around every part. */
const OUTLINE_WIDTH = 0.0016;

/**
 * The file's positions are compressed integers undone by the node's transform. The face and the grid
 * need real metres around each part's own pivot, so each part is rebuilt in float, once, at load.
 */
function partGeometry(mesh: THREE.Mesh, pivot: THREE.Vector3): THREE.BufferGeometry {
  mesh.updateWorldMatrix(true, false);
  const normalMatrix = new THREE.Matrix3().getNormalMatrix(mesh.matrixWorld);
  const source = mesh.geometry;
  const packedPosition = source.getAttribute('position');
  const packedNormal = source.getAttribute('normal');
  // The body part each vertex belongs to rides in the red channel of its colour (id * 16).
  const packedZone = source.getAttribute('color');
  const position = new Float32Array(packedPosition.count * 3);
  const normal = new Float32Array(packedPosition.count * 3);
  const zone = new Float32Array(packedPosition.count);
  const v = new THREE.Vector3();
  for (let i = 0; i < packedPosition.count; i++) {
    v.fromBufferAttribute(packedPosition, i).applyMatrix4(mesh.matrixWorld).sub(pivot).toArray(position, i * 3);
    v.fromBufferAttribute(packedNormal, i).applyMatrix3(normalMatrix).normalize().toArray(normal, i * 3);
    zone[i] = packedZone ? Math.round((packedZone.getX(i) * 255) / 16) : 0;
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(position, 3));
  geometry.setAttribute('normal', new THREE.BufferAttribute(normal, 3));
  geometry.setAttribute('aZone', new THREE.BufferAttribute(zone, 1));
  geometry.setIndex(source.getIndex());
  return geometry;
}

function outlineMaterial(): THREE.MeshBasicMaterial {
  const material = new THREE.MeshBasicMaterial({ color: 0x141414, side: THREE.BackSide });
  material.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader.replace(
      '#include <begin_vertex>',
      // An unlit material never computes `objectNormal`; the raw attribute is what it has.
      `#include <begin_vertex>\ntransformed += normalize(normal) * ${OUTLINE_WIDTH.toFixed(5)};`,
    );
  };
  return material;
}

export class Rig {
  readonly root = new THREE.Group();
  readonly face: Face;
  readonly wardrobe = new Wardrobe();
  readonly conduct = new Conduct();

  private readonly groups = {} as Record<Part, THREE.Group>;
  private yaw = 0;
  private pitch = 0;
  private dressedAt = -1;
  private cheered = true;

  constructor(source: THREE.Object3D) {
    const wire = wireUniforms(0x8a8984, 0.9, 0.55);
    this.face = new Face(CLAY, wire);
    const outline = outlineMaterial();

    for (const part of Object.keys(PIVOTS) as Part[]) {
      let mesh: THREE.Mesh | undefined;
      source.getObjectByName(part)?.traverse((node) => {
        if (!mesh && (node as THREE.Mesh).isMesh) mesh = node as THREE.Mesh;
      });
      if (!mesh) throw new Error(`humanoid figure has no part "${part}"`);
      const geometry = partGeometry(mesh, PIVOTS[part]);
      const group = new THREE.Group();
      group.position.copy(PIVOTS[part]);
      group.add(
        new THREE.Mesh(
          withQuadEdges(geometry),
          part === 'head' ? this.face.material : this.wardrobe.material(CLAY, wire, PIVOTS[part].y),
        ),
        new THREE.Mesh(geometry, outline),
      );
      this.groups[part] = group;
    }
    // The head rides on the upper body, so a sway of the shoulders carries it.
    this.groups.head.position.sub(PIVOTS.upper);
    this.groups.head.rotation.order = 'YXZ';
    this.groups.upper.add(this.groups.head);
    this.root.add(this.groups.lower, this.groups.upper);
  }

  /** Dresses the figure for `job`: the new outfit knits in from the neck down, and she looks it over. */
  wear(job: Job, time: number) {
    // Only a new outfit has her look herself over: the first `none` on load changes nothing.
    if (!this.wardrobe.wear(job, time)) return;
    this.dressedAt = time;
    this.cheered = false;
  }

  /** Frees the GPU side: every part's geometries and materials, and the face's texture. */
  dispose() {
    const materials = new Set<THREE.Material>();
    this.root.traverse((node) => {
      const mesh = node as THREE.Mesh;
      if (!mesh.isMesh) return;
      mesh.geometry.dispose();
      for (const material of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) materials.add(material);
    });
    for (const material of materials) material.dispose();
    this.face.dispose();
  }

  /**
   * `pointerX`/`pointerY` in −1..1. `still` holds the body (reduced motion); the face still lives. `heard` is the
   * caller's microphone level on a call, null otherwise; `onCall` turns her attention from the pointer to the viewer.
   */
  update(
    time: number,
    dt: number,
    pointerX: number,
    pointerY: number,
    level: number,
    speaking: boolean,
    still: boolean,
    heard: number | null = null,
    onCall = false,
    viseme: Viseme | null = null,
    voiceRemaining: number | null = null,
  ) {
    const progress = this.wardrobe.update(time);
    // While the fabric runs down her body she looks down at it, and back up as it reaches the thighs.
    const lookDown = this.dressedAt < 0 || still ? 0 : Math.sin(Math.PI * Math.min(1, (time - this.dressedAt) / 2.4));
    if (progress === 1 && this.dressedAt >= 0 && !this.cheered) {
      this.cheered = true;
      if (this.wardrobe.dressed) this.face.flash('happy', time + 1.6);
    }
    const shown = this.face.current(time);
    const act = this.conduct.update({
      time,
      dt,
      onCall,
      speaking,
      level,
      heard,
      pointerX,
      pointerY,
      canBlink: canBlink(shown),
      eyesBusy: EYES_BUSY.has(shown),
      voiceRemaining,
    });
    this.face.update(time, dt, act.gazeX, lookDown > 0.4 ? 1 : act.gazeY, act.lid, level, speaking, heard, viseme);
    const k = 1 - Math.exp(-dt * 3);
    this.yaw += ((still ? 0 : act.headYaw) - this.yaw) * k;
    this.pitch += ((still ? 0 : act.headPitch) - this.pitch) * k;
    const breath = still ? 0 : Math.sin(time * 1.05);
    const drift = still ? 0 : Math.sin(time * 0.31) * 0.025;
    const upper = this.groups.upper;
    // A turn starts at the eyes and ends at the waist: the body follows the head a little, late.
    upper.rotation.set(breath * 0.004, this.yaw * 0.14 + drift * 0.4, drift * 0.15);
    upper.scale.set(1 + breath * 0.002, 1, 1 + breath * 0.005);
    const nod = this.pitch + this.face.nod + (still ? 0 : act.nod) + lookDown * 0.34;
    // Mad, she turns her head a little away: the cold shoulder.
    const away = still ? 0 : this.face.turn;
    this.groups.head.rotation.set(nod, this.yaw * 0.85 + drift - lookDown * 0.12 + away, this.face.roll);
  }
}
