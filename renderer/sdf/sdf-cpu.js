// CPU evaluator for normalized SDF scenes. Mirrors the generated GLSL exactly
// so the on-screen probe reports the same geometry the shader renders.

import { applyMat3, length3 } from './math3.js';
import { CARVE_MATERIAL } from './scene.js';

function sdRoundBox(q, half, r) {
  const ax = Math.abs(q[0]) - half[0];
  const ay = Math.abs(q[1]) - half[1];
  const az = Math.abs(q[2]) - half[2];
  const ox = Math.max(ax, 0);
  const oy = Math.max(ay, 0);
  const oz = Math.max(az, 0);
  return Math.hypot(ox, oy, oz) + Math.min(Math.max(ax, Math.max(ay, az)), 0) - r;
}

function combine(op, a, b, k) {
  switch (op) {
    case 'union':
      return a.d <= b.d ? a : b;
    case 'intersect':
      return a.d >= b.d ? a : b;
    case 'subtract': {
      const d = Math.max(a.d, -b.d);
      // The visible surface belongs to the subtracted shape when its
      // (negated) field wins — that surface gets the carve material.
      return { d, mat: -b.d > a.d ? CARVE_MATERIAL : a.mat };
    }
    case 'smoothUnion': {
      if (k <= 0) return a.d <= b.d ? a : b;
      const h = Math.min(Math.max(0.5 + (0.5 * (b.d - a.d)) / k, 0), 1);
      const d = b.d * (1 - h) + a.d * h - k * h * (1 - h);
      return { d, mat: a.d <= b.d ? a.mat : b.mat };
    }
    default:
      throw new TypeError(`unsupported op: ${op}`);
  }
}

function evalNode(node, p) {
  if (node.kind === 'shape') {
    const v = [
      p[0] - node.translate[0],
      p[1] - node.translate[1],
      p[2] - node.translate[2],
    ];
    const q = applyMat3(node.rotT, v);
    const d = node.shape === 'sphere'
      ? length3(q) - node.radius
      : sdRoundBox(q, node.half, node.radius);
    return { d, mat: node.material };
  }
  let acc = evalNode(node.children[0], p);
  for (let i = 1; i < node.children.length; i += 1) {
    acc = combine(node.op, acc, evalNode(node.children[i], p), node.k);
  }
  return acc;
}

// Returns evalFn([x,y,z]) → { d, mat }.
export function evaluateScene(normalized) {
  const root = normalized.root;
  return (p) => evalNode(root, p);
}

// Sphere tracing shared with the on-screen probe. When the ray starts inside
// a solid (d < 0) it marches the negated field so it reports the inner wall
// it exits through, instead of collapsing onto a plane at the origin.
//
// Returns {
//   hit, converged, dist, iterations, mat, inside
// } where converged === false means the iteration budget ran out before the
// ray either hit a surface or escaped past maxDist.
export function raymarch(evalFn, ro, rd, { maxDist = 60, maxIter = 256, eps = 1e-3 } = {}) {
  const inside = evalFn(ro).d < 0;
  const sgn = inside ? -1 : 1;
  let t = 0;
  let iterations = 0;
  for (let i = 0; i < maxIter; i += 1) {
    iterations = i + 1;
    const h = evalFn([ro[0] + rd[0] * t, ro[1] + rd[1] * t, ro[2] + rd[2] * t]);
    const d = h.d * sgn;
    if (d < eps) {
      return { hit: true, converged: true, dist: t, iterations, mat: h.mat, inside };
    }
    t += d;
    if (t > maxDist) {
      return { hit: false, converged: true, dist: t, iterations, mat: -1, inside };
    }
  }
  return { hit: false, converged: false, dist: t, iterations, mat: -1, inside };
}
