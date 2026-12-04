// 射线-三角形求交（Möller–Trumbore，双面）。不做背面剔除，朝向单独记录，
// 由材质 side 策略决定是否接受；一个三角形对一条射线至多产生一个命中。
import { v3 } from './math.js';
import type { RawHit, Ray, WorldTriangle } from './types.js';

const BARY_EPS = 1e-6;
const T_EPS = 1e-9;

export function intersectTriangle(ray: Ray, tri: WorldTriangle): RawHit | null {
  const { a, b, c } = tri;
  const e1 = v3.sub(b, a);
  const e2 = v3.sub(c, a);
  const p = v3.cross(ray.dir, e2);
  const det = v3.dot(e1, p);
  if (Math.abs(det) < 1e-12) return null; // 射线与平面平行

  const invDet = 1 / det;
  const tvec = v3.sub(ray.origin, a);
  const u = v3.dot(tvec, p) * invDet;
  if (u < -BARY_EPS || u > 1 + BARY_EPS) return null;

  const q = v3.cross(tvec, e1);
  const v = v3.dot(ray.dir, q) * invDet;
  if (v < -BARY_EPS || u + v > 1 + BARY_EPS) return null;

  const t = v3.dot(e2, q) * invDet;
  if (t < T_EPS) return null;

  const point = v3.add(ray.origin, v3.scale(ray.dir, t));
  const facing: RawHit['facing'] = v3.dot(tri.normal, ray.dir) < 0 ? 'front' : 'back';

  // 材质面策略：front/back 为单面材质时按朝向过滤；double 一律接受。
  if (tri.material.side === 'front' && facing !== 'front') return null;
  if (tri.material.side === 'back' && facing !== 'back') return null;

  return { t, point, tri, facing, u: Math.max(0, u), v: Math.max(0, v) };
}
