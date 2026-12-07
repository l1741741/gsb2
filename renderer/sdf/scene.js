// Scene schema for the SDF proofer. A scene is plain JSON:
//
//   {
//     "name": "…",
//     "carveColor": "#d94f4f",            // optional, surfaces exposed by subtract
//     "root": <node>,
//     "insideView": { "target": […], "yaw": …, "pitch": …, "dist": … }  // optional
//   }
//
// node = shape | combine
// shape   = { "shape": "sphere",   "radius": 0.5, "translate": [x,y,z], "rotate": [rx,ry,rz], "color": "#…", "name": "…" }
//         | { "shape": "roundBox", "size": [x,y,z], "radius": 0.1, …same transform fields… }
// combine = { "op": "union" | "intersect" | "subtract" | "smoothUnion",
//             "k": 0.2,                    // smoothUnion only, 0 = hard seam
//             "children": [node, node, …] } // order matters; subtract = first minus the rest
//
// normalizeScene validates the JSON and returns a tree with precomputed
// transforms plus a material table. Material index 0 is always the carve
// material; shapes are 1-based in first-seen order.

import { rotationMatrix3, transpose3 } from './math3.js';

export const CARVE_MATERIAL = 0;
export const MAX_SHAPES = 15; // GLSL uniform array budget
export const OPS = ['union', 'intersect', 'subtract', 'smoothUnion'];

const PALETTE = ['#8fb4d9', '#d9a05f', '#9fd98f', '#d98fb4', '#b49fd9', '#8fd9d0'];
const DEFAULT_CARVE_COLOR = '#d94f4f';

function finiteNumber(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${name} must be a finite number`);
  }
  return value;
}

function nonNegativeNumber(value, name) {
  finiteNumber(value, name);
  if (value < 0) throw new RangeError(`${name} must be non-negative`);
  return value;
}

function vec3(value, name, fallback) {
  if (value === undefined) return fallback;
  if (!Array.isArray(value) || value.length !== 3) {
    throw new TypeError(`${name} must be an array of 3 numbers`);
  }
  return value.map((component, i) => finiteNumber(component, `${name}[${i}]`));
}

function color(value, name) {
  if (value === undefined) return null;
  if (typeof value !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(value)) {
    throw new TypeError(`${name} must be a #rrggbb color string`);
  }
  return value;
}

function normalizeNode(node, materials) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) {
    throw new TypeError('scene node must be an object');
  }

  if (node.op !== undefined) {
    if (!OPS.includes(node.op)) {
      throw new TypeError(`unsupported op: ${String(node.op)} (expected ${OPS.join(', ')})`);
    }
    if (!Array.isArray(node.children) || node.children.length < 2) {
      throw new TypeError(`op "${node.op}" needs at least 2 children`);
    }
    const k = node.op === 'smoothUnion' ? nonNegativeNumber(node.k ?? 0, 'smoothUnion k') : 0;
    return {
      kind: 'op',
      op: node.op,
      k,
      children: node.children.map((child, i) => {
        try {
          return normalizeNode(child, materials);
        } catch (err) {
          err.message = `${node.op}.children[${i}]: ${err.message}`;
          throw err;
        }
      }),
    };
  }

  if (node.shape === 'sphere' || node.shape === 'roundBox') {
    if (materials.length - 1 >= MAX_SHAPES) {
      throw new RangeError(`scene has more than ${MAX_SHAPES} shapes`);
    }
    if (node.shape === 'sphere' && node.radius === undefined) {
      throw new TypeError('sphere radius is required');
    }
    const radius = node.shape === 'sphere'
      ? nonNegativeNumber(node.radius, 'sphere radius')
      : nonNegativeNumber(node.radius ?? 0, 'roundBox radius');
    let size = null;
    let half = null;
    if (node.shape === 'roundBox') {
      size = vec3(node.size, 'roundBox size', null);
      if (size === null) throw new TypeError('roundBox size is required');
      size.forEach((s, i) => {
        if (s <= 0) throw new RangeError(`roundBox size[${i}] must be positive`);
        if (radius > s / 2) throw new RangeError('roundBox radius must not exceed half the smallest side');
      });
      half = size.map((s) => s / 2);
    }
    const translate = vec3(node.translate, 'translate', [0, 0, 0]);
    const rotate = vec3(node.rotate, 'rotate', [0, 0, 0]);
    const material = materials.length;
    materials.push({
      name: typeof node.name === 'string' ? node.name : `${node.shape} #${material}`,
      color: color(node.color, 'color') ?? PALETTE[(material - 1) % PALETTE.length],
    });
    return {
      kind: 'shape',
      shape: node.shape,
      radius,
      size,
      half,
      translate,
      rotate,
      rotT: transpose3(rotationMatrix3(rotate)), // world → local
      material,
    };
  }

  throw new TypeError(`unsupported shape: ${String(node.shape)} (expected sphere or roundBox)`);
}

export function normalizeScene(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('scene must be a JSON object');
  }
  if (input.root === undefined) throw new TypeError('scene.root is required');
  const materials = [{
    name: '挖除面 (carve)',
    color: color(input.carveColor, 'carveColor') ?? DEFAULT_CARVE_COLOR,
  }];
  const root = normalizeNode(input.root, materials);
  return {
    name: typeof input.name === 'string' ? input.name : '未命名场景',
    root,
    materials,
    insideView: input.insideView ?? null,
  };
}

// Recolor every smoothUnion node — used by the UI slider to retune the
// blend radius without editing the JSON by hand.
export function overrideSmoothK(node, k) {
  if (node.kind === 'op') {
    if (node.op === 'smoothUnion') node.k = k;
    node.children.forEach((child) => overrideSmoothK(child, k));
  }
}

export function firstSmoothK(node) {
  if (node.kind === 'op') {
    if (node.op === 'smoothUnion') return node.k;
    for (const child of node.children) {
      const found = firstSmoothK(child);
      if (found !== null) return found;
    }
  }
  return null;
}
