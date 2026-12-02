import * as THREE from 'three';
import { mergeVertices } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

/**
 * The model was modelled in quads and exported as triangles. Every quad became two triangles
 * whose shared edge is its diagonal: the longest edge of both. Pairing triangles across such
 * edges recovers the quads, and hiding the paired edge draws the modeller's grid, not the triangulation.
 */
function hiddenEdges(
  index: ArrayLike<number>,
  position: THREE.BufferAttribute | THREE.InterleavedBufferAttribute,
): { hidden: Uint8Array; partner: Int32Array } {
  const triangles = index.length / 3;
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  // Per triangle: squared length of the edge opposite each corner.
  const lengths = new Float32Array(index.length);
  for (let t = 0; t < triangles; t++) {
    for (let k = 0; k < 3; k++) {
      a.fromBufferAttribute(position, index[t * 3 + ((k + 1) % 3)]);
      b.fromBufferAttribute(position, index[t * 3 + ((k + 2) % 3)]);
      lengths[t * 3 + k] = a.distanceToSquared(b);
    }
  }
  const longest = (t: number, k: number) => {
    const l = lengths[t * 3 + k];
    return l >= lengths[t * 3 + ((k + 1) % 3)] && l >= lengths[t * 3 + ((k + 2) % 3)];
  };
  // Each edge's two sides (triangle * 3 + corner opposite the edge), for edges inside the surface.
  const sides = new Map<number, number[]>();
  for (let t = 0; t < triangles; t++) {
    for (let k = 0; k < 3; k++) {
      const i = index[t * 3 + ((k + 1) % 3)];
      const j = index[t * 3 + ((k + 2) % 3)];
      const key = Math.min(i, j) * 0x4000000 + Math.max(i, j);
      const list = sides.get(key);
      if (list) list.push(t * 3 + k);
      else sides.set(key, [t * 3 + k]);
    }
  }
  const hidden = new Uint8Array(triangles).fill(3);
  const partner = new Int32Array(triangles).fill(-1);
  const pair = (strict: boolean) => {
    for (const list of sides.values()) {
      if (list.length !== 2) continue;
      const [p, q] = list;
      const t = Math.floor(p / 3);
      const u = Math.floor(q / 3);
      if (hidden[t] !== 3 || hidden[u] !== 3) continue;
      // First pass: the diagonal of a square-ish quad, longest on both sides. Second pass: skewed
      // quads, where it is the longest edge of at least one of its two triangles.
      const ok = strict ? longest(t, p % 3) && longest(u, q % 3) : longest(t, p % 3) || longest(u, q % 3);
      if (!ok) continue;
      hidden[t] = p % 3;
      hidden[u] = q % 3;
      partner[t] = u;
      partner[u] = t;
    }
  };
  pair(true);
  pair(false);
  return { hidden, partner };
}

/** A stable pseudo-random number in 0..1 for an integer: the same quad gets the same number on every load. */
function hash(n: number): number {
  let x = Math.imul(n ^ 0x9e3779b9, 0x85ebca6b);
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35);
  return ((x ^ (x >>> 16)) >>> 0) / 4294967296;
}

/**
 * A copy of `source` with one triangle per three vertices and two attributes: `aBary`, each corner's
 * barycentric coordinate with the hidden edge pushed to 1 so the shader never draws it, and `aQuad`,
 * one random number per quad, so effects can treat a quad as one tile.
 */
export function withQuadEdges(source: THREE.BufferGeometry): THREE.BufferGeometry {
  const indexed = source.index ? source : mergeVertices(source);
  const index = indexed.index?.array ?? [];
  const { hidden, partner } = hiddenEdges(index, indexed.getAttribute('position'));
  const geometry = indexed.toNonIndexed();
  const bary = new Float32Array(index.length * 3);
  const quad = new Float32Array(index.length);
  for (let t = 0; t < hidden.length; t++) {
    const seed = hash(partner[t] < 0 ? t : Math.min(t, partner[t]));
    for (let corner = 0; corner < 3; corner++) {
      const o = (t * 3 + corner) * 3;
      bary[o + corner] = 1;
      if (hidden[t] < 3) bary[o + hidden[t]] = 1;
      quad[t * 3 + corner] = seed;
    }
  }
  geometry.setAttribute('aBary', new THREE.BufferAttribute(bary, 3));
  geometry.setAttribute('aQuad', new THREE.BufferAttribute(quad, 1));
  return geometry;
}

/** Shader pieces that draw the grid in screen pixels, so lines stay one hairline wide at any distance. */
export const WIRE_VERTEX = {
  head: 'attribute vec3 aBary;\nvarying vec3 vBary;',
  body: 'vBary = aBary;',
};
export const WIRE_FRAGMENT = {
  head: `varying vec3 vBary;
uniform vec3 uWireColor;
uniform float uWireWidth;
uniform float uWireStrength;
float wireLine() {
  vec3 w = fwidth(vBary) * uWireWidth;
  vec3 s = smoothstep(w * 0.5, w * 1.5, vBary);
  return 1.0 - min(min(s.x, s.y), s.z);
}`,
  // After the surface colour is known, before lighting: the line is ink on the material, so it is lit with it.
  color: 'diffuseColor.rgb = mix(diffuseColor.rgb, uWireColor, wireLine() * uWireStrength);',
};

export function wireUniforms(color: THREE.ColorRepresentation, width: number, strength: number) {
  return {
    uWireColor: { value: new THREE.Color(color) },
    uWireWidth: { value: width },
    uWireStrength: { value: strength },
  };
}
