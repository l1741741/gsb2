// 简易 BVH：对世界三角形建层次包围盒，射线遍历收集全部命中（校样需要每像素的完整表面列表）。
import type { RawHit, Ray, Vec3, WorldTriangle } from './types.js';
import { intersectTriangle } from './raycast.js';

interface BvhNode {
  min: Vec3;
  max: Vec3;
  left?: BvhNode;
  right?: BvhNode;
  /** 叶子节点的三角形在 indices 中的区间。 */
  start?: number;
  count?: number;
}

const LEAF_SIZE = 4;

function triangleBounds(t: WorldTriangle): { min: Vec3; max: Vec3 } {
  const min: Vec3 = [Infinity, Infinity, Infinity];
  const max: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (const p of [t.a, t.b, t.c]) {
    for (let k = 0; k < 3; k++) {
      if (p[k] < min[k]) min[k] = p[k];
      if (p[k] > max[k]) max[k] = p[k];
    }
  }
  return { min, max };
}

function mergeBounds(a: Vec3, b: Vec3): { min: Vec3; max: Vec3 } {
  return {
    min: [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.min(a[2], b[2])],
    max: [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.max(a[2], b[2])],
  };
}

export class Bvh {
  private root: BvhNode;
  /** 重排后的三角形引用（叶子区间指向这里）。 */
  private order: WorldTriangle[];

  constructor(triangles: WorldTriangle[]) {
    this.order = triangles.slice();
    this.root = this.build(0, this.order.length);
  }

  private build(start: number, end: number): BvhNode {
    const slice = this.order.slice(start, end);
    let min: Vec3 = [Infinity, Infinity, Infinity];
    let max: Vec3 = [-Infinity, -Infinity, -Infinity];
    let centroidMin: Vec3 = [Infinity, Infinity, Infinity];
    let centroidMax: Vec3 = [-Infinity, -Infinity, -Infinity];
    for (const t of slice) {
      const tb = triangleBounds(t);
      const merged = mergeBounds(min, max);
      min = merged.min;
      max = merged.max;
      const c: Vec3 = [
        (tb.min[0] + tb.max[0]) / 2,
        (tb.min[1] + tb.max[1]) / 2,
        (tb.min[2] + tb.max[2]) / 2,
      ];
      centroidMin = [
        Math.min(centroidMin[0], c[0]),
        Math.min(centroidMin[1], c[1]),
        Math.min(centroidMin[2], c[2]),
      ];
      centroidMax = [
        Math.max(centroidMax[0], c[0]),
        Math.max(centroidMax[1], c[1]),
        Math.max(centroidMax[2], c[2]),
      ];
    }

    const count = end - start;
    if (count <= LEAF_SIZE) {
      return { min, max, start, count };
    }

    // 取质心跨度最大的轴做中位分割。
    const span: Vec3 = [
      centroidMax[0] - centroidMin[0],
      centroidMax[1] - centroidMin[1],
      centroidMax[2] - centroidMin[2],
    ];
    const axis = span[0] >= span[1] && span[0] >= span[2] ? 0 : span[1] >= span[2] ? 1 : 2;
    const local = this.order.slice(start, end).sort((t1, t2) => {
      const c1 = (t1.a[axis] + t1.b[axis] + t1.c[axis]) / 3;
      const c2 = (t2.a[axis] + t2.b[axis] + t2.c[axis]) / 3;
      return c1 - c2;
    });
    for (let i = 0; i < local.length; i++) this.order[start + i] = local[i];
    const mid = start + Math.floor(count / 2);
    const left = this.build(start, mid);
    const right = this.build(mid, end);
    return { min, max, left, right };
  }

  /** 收集与射线相交的全部三角形命中（不排序）。 */
  collect(ray: Ray, out: RawHit[]): void {
    this.traverse(this.root, ray, out);
  }

  private traverse(node: BvhNode, ray: Ray, out: RawHit[]): void {
    if (!rayAabb(ray, node.min, node.max)) return;
    if (node.count !== undefined && node.start !== undefined) {
      for (let i = node.start; i < node.start + node.count; i++) {
        const hit = intersectTriangle(ray, this.order[i]);
        if (hit) out.push(hit);
      }
      return;
    }
    if (node.left) this.traverse(node.left, ray, out);
    if (node.right) this.traverse(node.right, ray, out);
  }
}

/** 射线与 AABB 的 slab 测试；返回是否相交（t>=0）。 */
export function rayAabb(ray: Ray, min: Vec3, max: Vec3): boolean {
  let tmin = 0;
  let tmax = Infinity;
  for (let k = 0; k < 3; k++) {
    const o = ray.origin[k];
    const d = ray.dir[k];
    if (Math.abs(d) < 1e-12) {
      if (o < min[k] || o > max[k]) return false;
      continue;
    }
    let t1 = (min[k] - o) / d;
    let t2 = (max[k] - o) / d;
    if (t1 > t2) {
      const tmp = t1;
      t1 = t2;
      t2 = tmp;
    }
    tmin = Math.max(tmin, t1);
    tmax = Math.min(tmax, t2);
    if (tmin > tmax) return false;
  }
  return tmax >= 0 && tmin <= Infinity;
}

/** 暴力收集（测试与 BVH 对拍用）。 */
export function collectBruteForce(triangles: WorldTriangle[], ray: Ray): RawHit[] {
  const out: RawHit[] = [];
  for (const t of triangles) {
    const hit = intersectTriangle(ray, t);
    if (hit) out.push(hit);
  }
  return out;
}
