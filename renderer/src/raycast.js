// 射线—三角网格求交与实体侧（内法向）判定。
//
// 测量语义：从选中表面点 P 沿“面向实体内部”的单位法向 d 发射射线，
// 取 P 之后的第一个网格交点作为“第一次离开实体”的位置；
// 后续交点（进入另一个壁/另一组件）只计数、绝不计入厚度。

import { add, sub, scale, dot, cross, normalize, length } from './math3d.js';

// 通用探测方向：取三个分量都不与坐标轴平行的固定方向，降低绕数统计时
// 射线恰好贴边/贴面的概率。
export const PROBE_RAY = normalize([0.137, 0.713, 0.361]);

// 射线与单个三角形求交（Möller–Trumbore）。
// 返回 { t, u, v }（t 为沿单位方向的距离，u/v 为重心坐标权重）或 null。
export function rayTriangle(origin, dir, a, b, c, options = {}) {
  const baryEps = options.baryEps ?? 1e-8;
  const denEps = options.denEps ?? 1e-12;

  const e1 = sub(b, a);
  const e2 = sub(c, a);
  const p = cross(dir, e2);
  const det = dot(e1, p);
  if (Math.abs(det) < denEps) return null; // 射线与三角形平面平行

  const invDet = 1 / det;
  const tvec = sub(origin, a);
  const u = dot(tvec, p) * invDet;
  if (u < -baryEps || u > 1 + baryEps) return null;

  const q = cross(tvec, e1);
  const v = dot(dir, q) * invDet;
  if (v < -baryEps || u + v > 1 + baryEps + baryEps) return null;

  const t = dot(e2, q) * invDet;
  return { t, u, v };
}

// 求射线与整个网格的全部交点（按 t 升序）。
// options: skipFaceIds(Set)、minT、maxT、faceIds(限定集合)、baryEps。
export function intersectMesh(mesh, origin, dir, options = {}) {
  const {
    skipFaceIds = null,
    minT = 0,
    maxT = Infinity,
    faceIds = null,
    baryEps,
  } = options;
  const hits = [];
  const d = normalize(dir);
  for (const face of mesh.faces) {
    if (skipFaceIds?.has(face.id)) continue;
    if (faceIds && !faceIds.has(face.id)) continue;
    if (face.normal[0] === 0 && face.normal[1] === 0 && face.normal[2] === 0) continue; // 退化面
    const [a, b, c] = face.v.map((vi) => mesh.vertices[vi]);
    const rt = rayTriangle(origin, d, a, b, c, { baryEps });
    if (!rt || !Number.isFinite(rt.t)) continue;
    if (rt.t < minT || rt.t > maxT) continue;
    hits.push({
      faceId: face.id,
      group: face.group,
      t: rt.t,
      u: rt.u,
      v: rt.v,
      bary: [1 - rt.u - rt.v, rt.u, rt.v],
      point: add(origin, scale(d, rt.t)),
      normal: face.normal,
    });
  }
  hits.sort((h1, h2) => h1.t - h2.t);
  return hits;
}

// 有向绕数（射线穿越法）：从 point 沿 rayDir 发射，每个前向交点按
// 三角形绕向法向与射线方向的点积符号累加。对闭合且朝向一致的网格，
// 实体内部该值非 0（外壳为 +1，含内腔的材料区为 +1；空腔/外部为 0）。
// 我们只需要“零/非零”来判断探测点位于实体侧还是空气侧。
export function windingSignSum(mesh, point, rayDir = PROBE_RAY, minT = 1e-9) {
  const dir = normalize(rayDir);
  let sum = 0;
  let crossings = 0;
  for (const face of mesh.faces) {
    if (face.area2 === 0) continue;
    const [a, b, c] = face.v.map((vi) => mesh.vertices[vi]);
    const rt = rayTriangle(point, dir, a, b, c, { baryEps: 1e-9 });
    if (!rt || rt.t < minT) continue;
    const s = dot(face.normal, dir);
    if (Math.abs(s) < 1e-12) continue; // 擦边平行穿越，不计
    sum += s > 0 ? 1 : -1;
    crossings += 1;
  }
  return { sum, crossings };
}

// 判定从采样点沿哪个方向进入实体。
// 返回 { dir, mode, ambiguity?, wPlus, wMinus, message? }
//   mode: 'normal'（沿绕向法向）| 'reversed'（沿 -绕向法向）
//         | 'convention'（干净闭合一致网格探测退化时，按约定向内 = -n）
//         | 'assumed'（网格有拓扑缺陷，绕数不可靠，按惯例 -n 尝试，需人工确认）
export function resolveInwardDirection(mesh, face, point, validation = null) {
  const n = face.normal;
  if (length(n) === 0) {
    return { dir: [0, 0, 0], mode: 'degenerate', message: '起始面退化，法向为零' };
  }
  const probeDistance = 1e-6 * mesh.bounds.diag;
  const plusPoint = add(point, scale(n, probeDistance));
  const minusPoint = sub(point, scale(n, probeDistance));
  const wPlus = windingSignSum(mesh, plusPoint);
  const wMinus = windingSignSum(mesh, minusPoint);

  // 只有通过全部拓扑校验的闭合一致网格，绕数探测才可靠（它还能兼容
  // 整体反向绕向与嵌套壳体的实体侧判定）。
  if (validation && validation.status === 'clean') {
    const plusInside = wPlus.sum !== 0;
    const minusInside = wMinus.sum !== 0;
    if (plusInside && !minusInside) {
      return { dir: n, mode: 'normal', wPlus: wPlus.sum, wMinus: wMinus.sum };
    }
    if (minusInside && !plusInside) {
      return { dir: scale(n, -1), mode: 'reversed', wPlus: wPlus.sum, wMinus: wMinus.sum };
    }
    // 探测点本身落在另一个面/端盖上导致双侧都为零：按契约约定取 -n，不降级。
    return {
      dir: scale(n, -1),
      mode: 'convention',
      wPlus: wPlus.sum,
      wMinus: wMinus.sum,
    };
  }

  // 开放边/朝向冲突/退化网格的绕数不具备封闭性，可能把外侧误判为实体侧。
  // 建模惯例仍是“三角形绕向法向朝外”，故向内 = -n；标记 assumed，
  // 由测量层把该读数列为待确认（严格模式可进一步判不可用）。
  return {
    dir: scale(n, -1),
    mode: 'assumed',
    ambiguous: true,
    wPlus: wPlus.sum,
    wMinus: wMinus.sum,
    message: '网格存在开放边/朝向/退化问题，实体侧按面绕向的反方向（-法向）假定，读数需人工确认',
  };
}

// 在网格中找包含某坐标点的三角形（用于夹具探针把“逻辑侧面”映射到具体面编号）。
// 优先返回重心坐标全部 >= -tol 的面；点恰在边上时可能返回多个，取面积最小者。
export function findFaceContainingPoint(mesh, point, tol = 1e-7) {
  let best = null;
  for (const face of mesh.faces) {
    const [a, b, c] = face.v.map((vi) => mesh.vertices[vi]);
    const n = face.normal;
    const planeDist = dot(sub(point, a), n);
    const scaleTol = 1e-7 * mesh.bounds.diag;
    if (Math.abs(planeDist) > scaleTol) continue;
    // 直接解点在三角形内的重心坐标。
    const e1 = sub(b, a);
    const e2 = sub(c, a);
    const d00 = dot(e1, e1);
    const d01 = dot(e1, e2);
    const d11 = dot(e2, e2);
    const d20 = sub(point, a);
    const d21 = dot(d20, e1);
    const d22 = dot(d20, e2);
    const denom = d00 * d11 - d01 * d01;
    if (Math.abs(denom) < 1e-18) continue;
    const v = (d11 * d21 - d01 * d22) / denom;
    const u = (d00 * d22 - d01 * d21) / denom;
    const bary = [1 - u - v, u, v];
    if (bary.every((w) => w >= -tol)) {
      if (!best || face.area2 < best.area2) best = { face, bary };
    }
  }
  return best;
}

// 相机拾取：屏幕射线与网格最近交点。
export function pickMesh(mesh, origin, dir) {
  const hits = intersectMesh(mesh, origin, dir, { minT: 1e-9 });
  return hits[0] ?? null;
}
