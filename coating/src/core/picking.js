// 射线-三角面拾取（Möller–Trumbore，双面命中，返回最近交点）。

import { sub3 } from './math.js';

const EPS = 1e-9;

export function rayTriangle(origin, dir, a, b, c) {
  const e1 = sub3(b, a);
  const e2 = sub3(c, a);
  const p = [
    dir[1] * e2[2] - dir[2] * e2[1],
    dir[2] * e2[0] - dir[0] * e2[2],
    dir[0] * e2[1] - dir[1] * e2[0],
  ];
  const det = e1[0] * p[0] + e1[1] * p[1] + e1[2] * p[2];
  if (Math.abs(det) < EPS) return null; // 平行
  const invDet = 1 / det;
  const tvec = [origin[0] - a[0], origin[1] - a[1], origin[2] - a[2]];
  const u = (tvec[0] * p[0] + tvec[1] * p[1] + tvec[2] * p[2]) * invDet;
  if (u < 0 || u > 1) return null;
  const q = [
    tvec[1] * e1[2] - tvec[2] * e1[1],
    tvec[2] * e1[0] - tvec[0] * e1[2],
    tvec[0] * e1[1] - tvec[1] * e1[0],
  ];
  const v = (dir[0] * q[0] + dir[1] * q[1] + dir[2] * q[2]) * invDet;
  if (v < 0 || u + v > 1) return null;
  const t = (e2[0] * q[0] + e2[1] * q[1] + e2[2] * q[2]) * invDet;
  if (t < EPS) return null;
  return { t, u, v };
}

// 在整个模型上拾取；返回最近的面。
export function pickFace(model, ray) {
  let best = null;
  for (const node of model.nodes) {
    const p = node.worldPositions;
    const idx = node.indices;
    for (let f = 0; f < node.faceCount; f++) {
      const ia = idx[f * 3] * 3;
      const ib = idx[f * 3 + 1] * 3;
      const ic = idx[f * 3 + 2] * 3;
      const a = [p[ia], p[ia + 1], p[ia + 2]];
      const b = [p[ib], p[ib + 1], p[ib + 2]];
      const c = [p[ic], p[ic + 1], p[ic + 2]];
      const hit = rayTriangle(ray.origin, ray.dir, a, b, c);
      if (hit && (!best || hit.t < best.t)) {
        best = {
          nodeId: node.id,
          nodeName: node.name,
          face: f,
          t: hit.t,
          point: [
            ray.origin[0] + ray.dir[0] * hit.t,
            ray.origin[1] + ray.dir[1] * hit.t,
            ray.origin[2] + ray.dir[2] * hit.t,
          ],
        };
      }
    }
  }
  return best;
}
