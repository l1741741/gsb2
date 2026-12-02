// 边的逐段可见性分析。
//
// 关键原则（对应需求 3）：
//  - 不按整条边的平均深度决定遮挡；
//  - 对每条边，求它在每个投影三角形内的参数区间（2D 线段裁剪）；
//  - 边深度与三角形深度在该区间内都关于边参数 t 线性，差值为线性函数，
//    深度前后交叉处显式求根并加入拆分点；
//  - 所有区间端点 + 交叉根组成断点，排序去重后逐段用中点判定遮挡，
//    因此每一段的可见性恒定，部分遮挡的边会被拆成可见/隐藏多段。

import { projectToCamera } from './math.js';

const T_EPS = 1e-10;
const DEDUP_T = 1e-9;

function buildTriangleGrid(tris2D, bounds, cell) {
  const grid = new Map();
  const key = (cx, cy) => `${cx},${cy}`;
  tris2D.forEach((t, ti) => {
    const x0 = Math.floor(t.bbox.minX / cell);
    const x1 = Math.floor(t.bbox.maxX / cell);
    const y0 = Math.floor(t.bbox.minY / cell);
    const y1 = Math.floor(t.bbox.maxY / cell);
    for (let cx = x0; cx <= x1; cx++) {
      for (let cy = y0; cy <= y1; cy++) {
        const k = key(cx, cy);
        let arr = grid.get(k);
        if (!arr) {
          arr = [];
          grid.set(k, arr);
        }
        arr.push(ti);
      }
    }
  });
  return { grid, cell, key, bounds };
}

/**
 * 把同一边的原始分段合并成同可见性游程，返回 [{t0,t1,hidden,frac}]。
 * 用于自检/统计中判断一条边是否存在“两侧都有足够长度”的局部遮挡拆分。
 */
export function mergeRuns(parts) {
  const runs = [];
  for (const p of parts) {
    const last = runs[runs.length - 1];
    if (last && last.hidden === p.hidden && Math.abs(last.t1 - p.t0) < 1e-9) {
      last.t1 = p.t1;
    } else {
      runs.push({ t0: p.t0, t1: p.t1, hidden: p.hidden });
    }
  }
  for (const r of runs) r.frac = Math.max(0, r.t1 - r.t0);
  return runs;
}

/**
 * 分析网格中所有边在给定正交相机下的分段可见性。
 * 返回 { edgeResults: [{ edge, degenerate, parts:[{t0,t1,hidden}], breakCount }],
 *        stats: { degenerateEdges, splitEdges, mixedEdges } }
 */
export function analyzeVisibility(mesh, cam, target) {
  const pos = mesh.pos;
  const nV = mesh.vertexCount;
  const camXYZ = new Float64Array(nV * 3);
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < nV; i++) {
    const p = [pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]];
    const q = projectToCamera(p, cam, target);
    camXYZ[i * 3] = q[0];
    camXYZ[i * 3 + 1] = q[1];
    camXYZ[i * 3 + 2] = q[2];
    if (q[0] < minX) minX = q[0];
    if (q[0] > maxX) maxX = q[0];
    if (q[1] < minY) minY = q[1];
    if (q[1] > maxY) maxY = q[1];
  }
  const span = Math.max(maxX - minX, maxY - minY, 1);
  const areaEps = 1e-12 * span * span;
  const depthEps = 1e-7 * span;

  // 叉积 h = ed × (p-Q0) 的浮点误差量级容差，按参与运算的坐标尺度自适应。
  const crossTol = (edx, edy, px, py) =>
    1e-10 * (Math.abs(edx) + Math.abs(edy)) * (Math.abs(px) + Math.abs(py)) + 1e-12;

  // 每个三角形的相机坐标、投影面积与包围盒。
  const tris2D = mesh.faces.map((f, ti) => {
    const q0 = [camXYZ[f.a * 3], camXYZ[f.a * 3 + 1], camXYZ[f.a * 3 + 2]];
    const q1 = [camXYZ[f.b * 3], camXYZ[f.b * 3 + 1], camXYZ[f.b * 3 + 2]];
    const q2 = [camXYZ[f.c * 3], camXYZ[f.c * 3 + 1], camXYZ[f.c * 3 + 2]];
    const ex = q1[0] - q0[0];
    const ey = q1[1] - q0[1];
    const fx = q2[0] - q0[0];
    const fy = q2[1] - q0[1];
    const area2 = ex * fy - ey * fx;
    const minXt = Math.min(q0[0], q1[0], q2[0]);
    const maxXt = Math.max(q0[0], q1[0], q2[0]);
    const minYt = Math.min(q0[1], q1[1], q2[1]);
    const maxYt = Math.max(q0[1], q1[1], q2[1]);
    return { ti, q: [q0, q1, q2], area2, bbox: { minX: minXt, maxX: maxXt, minY: minYt, maxY: maxYt } };
  });

  const cell = span / 32;
  const spatial = buildTriangleGrid(tris2D, { minX, maxX, minY, maxY }, cell);
  const stamp = new Int32Array(mesh.faces.length);
  let stampId = 0;

  const edgeResults = [];
  let degenerateEdges = 0;
  let splitEdges = 0;
  let mixedEdges = 0;

  for (const edge of mesh.edges) {
    const Ax = camXYZ[edge.u * 3];
    const Ay = camXYZ[edge.u * 3 + 1];
    const Ad = camXYZ[edge.u * 3 + 2];
    const Bx = camXYZ[edge.v * 3];
    const By = camXYZ[edge.v * 3 + 1];
    const Bd = camXYZ[edge.v * 3 + 2];
    const dx = Bx - Ax;
    const dy = By - Ay;
    const L2 = dx * dx + dy * dy;

    if (L2 < 1e-12 * span * span) {
      // 边平行于视线、投影退化为点：作为线没有可绘制长度，交由上层跳过。
      degenerateEdges++;
      edgeResults.push({ edge, degenerate: true, parts: [], breakCount: 0 });
      continue;
    }

    // 宽相：取与边投影包围盒相交的网格单元里的三角形，去重。
    stampId++;
    const candidates = [];
    const cx0 = Math.floor(Math.min(Ax, Bx) / cell);
    const cx1 = Math.floor(Math.max(Ax, Bx) / cell);
    const cy0 = Math.floor(Math.min(Ay, By) / cell);
    const cy1 = Math.floor(Math.max(Ay, By) / cell);
    for (let cx = cx0; cx <= cx1; cx++) {
      for (let cy = cy0; cy <= cy1; cy++) {
        const arr = spatial.grid.get(spatial.key(cx, cy));
        if (!arr) continue;
        for (const ti of arr) {
          if (stamp[ti] !== stampId) {
            stamp[ti] = stampId;
            candidates.push(ti);
          }
        }
      }
    }

    const breaks = [0, 1];
    // 记录每个候选三角形在该边上的深度差线性系数，供中点判定复用。
    const overlaps = [];

    for (const ti of candidates) {
      const T = tris2D[ti];
      if (Math.abs(T.area2) < areaEps) continue; // 投影退化（侧视）三角形
      if (edge.faces.includes(ti)) continue; // 边的邻接面与边共面，深度恒等，不算遮挡

      // 线段 p(t)=A+t(B-A) 对投影三角形做半平面裁剪，求 t 区间 [lo,hi]。
      let lo = 0;
      let hi = 1;
      const sign = T.area2 > 0 ? 1 : -1;
      let clipped = true;
      for (let e = 0; e < 3; e++) {
        const Q0 = T.q[e];
        const Q1 = T.q[(e + 1) % 3];
        const edx = Q1[0] - Q0[0];
        const edy = Q1[1] - Q0[1];
        // h(t) = cross(edgeDir(Q0->Q1), p(t)-Q0)
        const h0 = edx * (Ay - Q0[1]) - edy * (Ax - Q0[0]);
        const hd = edx * dy - edy * dx;
        const tol = crossTol(edx, edy, Ax - Q0[0], Ay - Q0[1])
          + crossTol(edx, edy, dx, dy);
        // 内部满足 sign * h(t) >= -tol。
        if (Math.abs(hd) <= 1e-12 * (Math.abs(edx) + Math.abs(edy)) * (Math.abs(dx) + Math.abs(dy)) + 1e-18) {
          if (sign * h0 < -tol) {
            clipped = false;
            break;
          }
          continue;
        }
        const root = -h0 / hd; // h(t)=0
        if (sign * hd > 0) {
          // h 随 t 增大而增大（按 sign 校正后），要求 t >= root 附近
          const bound = root - tol / Math.abs(hd);
          if (bound > lo) lo = bound;
        } else {
          const bound = root + tol / Math.abs(hd);
          if (bound < hi) hi = bound;
        }
        if (lo > hi + T_EPS) {
          clipped = false;
          break;
        }
      }
      if (!clipped || hi < 0 || lo > 1 || hi - lo < T_EPS) continue;
      lo = Math.max(0, lo);
      hi = Math.min(1, hi);
      if (hi - lo < T_EPS) continue;

      breaks.push(lo, hi);

      // 三角形所在平面在相机坐标 (X,Y,Z) 下为 N·Q = k；
      // 由投影非退化知 N.z = area2 != 0，可把三角形深度写成 dT(t) 的线性式。
      const Q0 = T.q[0];
      const Q1 = T.q[1];
      const Q2 = T.q[2];
      const e1 = [Q1[0] - Q0[0], Q1[1] - Q0[1], Q1[2] - Q0[2]];
      const e2 = [Q2[0] - Q0[0], Q2[1] - Q0[1], Q2[2] - Q0[2]];
      const Nx = e1[1] * e2[2] - e1[2] * e2[1];
      const Ny = e1[2] * e2[0] - e1[0] * e2[2];
      const Nz = e1[0] * e2[1] - e1[1] * e2[0]; // == area2（带符号）
      const k = Nx * Q0[0] + Ny * Q0[1] + Nz * Q0[2];
      // dT(t) = (k - Nx*(Ax+t dx) - Ny*(Ay+t dy)) / Nz
      const dT0 = (k - Nx * Ax - Ny * Ay) / Nz;
      const dTd = -(Nx * dx + Ny * dy) / Nz;
      const edgeD0 = Ad;
      const edgeDd = Bd - Ad;
      const delta0 = dT0 - edgeD0;
      const deltaD = dTd - edgeDd; // delta(t)=delta0 + deltaD*t

      overlaps.push({ ti, lo, hi, delta0, deltaD });

      // 深度前后交叉点：差值过零处必须拆段，不能用整条平均深度。
      if (Math.abs(deltaD) > 1e-12 * span) {
        const root = -delta0 / deltaD;
        if (root > lo + T_EPS && root < hi - T_EPS) breaks.push(root);
      }
    }

    // 排序 + 去重断点。
    breaks.sort((a, b) => a - b);
    const bp = [];
    for (const b of breaks) {
      const v = Math.max(0, Math.min(1, b));
      if (!bp.length || Math.abs(v - bp[bp.length - 1]) > DEDUP_T) bp.push(v);
      else if (Math.abs(v - bp[bp.length - 1]) > 1e-12) bp[bp.length - 1] = (bp[bp.length - 1] + v) / 2;
    }
    if (bp[0] > T_EPS) bp.unshift(0);
    if (bp[bp.length - 1] < 1 - T_EPS) bp.push(1);

    const parts = [];
    let edgeMixed = false;
    for (let i = 0; i + 1 < bp.length; i++) {
      const t0 = bp[i];
      const t1 = bp[i + 1];
      if (t1 - t0 < DEDUP_T) continue;
      const tm = (t0 + t1) / 2;
      const qx = Ax + tm * dx;
      const qy = Ay + tm * dy;
      const edgeD = Ad + tm * (Bd - Ad);

      let hidden = false;
      for (const ov of overlaps) {
        if (tm < ov.lo - T_EPS || tm > ov.hi + T_EPS) continue;
        const T = tris2D[ov.ti];
        // 中点是否在投影三角形内（半平面）。
        const sign = T.area2 > 0 ? 1 : -1;
        let inside = true;
        for (let e = 0; e < 3; e++) {
          const Q0 = T.q[e];
          const Q1 = T.q[(e + 1) % 3];
          const edx = Q1[0] - Q0[0];
          const edy = Q1[1] - Q0[1];
          const h = edx * (qy - Q0[1]) - edy * (qx - Q0[0]);
          const tol = crossTol(edx, edy, qx - Q0[0], qy - Q0[1]);
          if (sign * h < -tol) {
            inside = false;
            break;
          }
        }
        if (!inside) continue;
        const dT = ov.delta0 + ov.deltaD * tm + edgeD; // = dT(tm)
        if (dT - edgeD > depthEps) {
          hidden = true; // 该三角形在同一屏幕位置更靠近相机 -> 挡住此段
          break;
        }
      }
      parts.push({ t0, t1, hidden });
    }

    const flags = new Set(parts.map((p) => p.hidden));
    if (flags.size > 1) edgeMixed = true;
    if (bp.length > 2) splitEdges++;
    if (edgeMixed) mixedEdges++;
    edgeResults.push({ edge, degenerate: false, parts, breakCount: bp.length, mixed: edgeMixed });
  }

  return {
    edgeResults,
    camXYZ,
    cameraBounds: { minX, maxX, minY, maxY, span },
    stats: { degenerateEdges, splitEdges, mixedEdges, edgeCount: mesh.edges.length },
  };
}
