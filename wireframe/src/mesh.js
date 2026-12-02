// 三角面网格：坐标焊接、边拓扑、朝向一致化、二面角分类，
// OBJ / ASCII+二进制 STL 解析，以及两个自带测试模型。零依赖。

import { cross, dot, sub } from './math.js';

const WELD_DECIMALS = 6;

function weldPositions(positions, triangles) {
  // positions: 数字数组 [x,y,z,...]；triangles: [[a,b,c],...]（索引指向 positions）
  const map = new Map();
  const out = [];
  const remap = new Array(positions.length / 3);
  for (let i = 0; i < positions.length / 3; i++) {
    const x = positions[i * 3];
    const y = positions[i * 3 + 1];
    const z = positions[i * 3 + 2];
    const key = `${x.toFixed(WELD_DECIMALS)}|${y.toFixed(WELD_DECIMALS)}|${z.toFixed(WELD_DECIMALS)}`;
    let idx = map.get(key);
    if (idx === undefined) {
      idx = out.length / 3;
      map.set(key, idx);
      out.push(x, y, z);
    }
    remap[i] = idx;
  }
  const tris = triangles.map((t) => [remap[t[0]], remap[t[1]], remap[t[2]]]);
  return { positions: out, triangles: tris };
}

function faceNormal(pos, tri) {
  const a = [pos[tri[0] * 3], pos[tri[0] * 3 + 1], pos[tri[0] * 3 + 2]];
  const b = [pos[tri[1] * 3], pos[tri[1] * 3 + 1], pos[tri[1] * 3 + 2]];
  const c = [pos[tri[2] * 3], pos[tri[2] * 3 + 1], pos[tri[2] * 3 + 2]];
  const n = cross(sub(b, a), sub(c, a));
  const l = Math.hypot(n[0], n[1], n[2]) || 1;
  return [n[0] / l, n[1] / l, n[2] / l];
}

function signedVolume(pos, tris) {
  let sum = 0;
  for (const t of tris) {
    const a = [pos[t[0] * 3], pos[t[0] * 3 + 1], pos[t[0] * 3 + 2]];
    const b = [pos[t[1] * 3], pos[t[1] * 3 + 1], pos[t[1] * 3 + 2]];
    const c = [pos[t[2] * 3], pos[t[2] * 3 + 1], pos[t[2] * 3 + 2]];
    sum += dot(a, cross(b, c));
  }
  return sum / 6;
}

/**
 * 让闭合流形网格的面朝向一致（共享边方向相反），并按有符号体积统一到朝外。
 * 多个连通分量分别处理。非流形边（>2 面）不参与传播。
 */
function orientConsistent(mesh) {
  const { triangles, faces, edges } = mesh;
  const F = triangles.length;
  const adj = Array.from({ length: F }, () => []);
  for (const e of edges) {
    const fs = e.faces;
    for (let i = 0; i < fs.length; i++) {
      for (let j = i + 1; j < fs.length; j++) {
        adj[fs[i]].push({ other: fs[j], edge: e });
        adj[fs[j]].push({ other: fs[i], edge: e });
      }
    }
  }

  const flipped = new Array(F).fill(false);
  const seen = new Uint8Array(F);

  const directedSign = (fi, edge, isFlipped) => {
    const t = triangles[fi];
    const dirs = [
      [t[0], t[1]],
      [t[1], t[2]],
      [t[2], t[0]],
    ];
    for (const [u, v] of dirs) {
      const pair = u < v ? `${u}|${v}` : `${v}|${u}`;
      if (pair === edge.key) {
        let s = u === edge.u && v === edge.v ? 1 : -1;
        return isFlipped ? -s : s;
      }
    }
    return 0;
  };

  for (let start = 0; start < F; start++) {
    if (seen[start]) continue;
    seen[start] = 1;
    const component = [start];
    const queue = [start];
    let head = 0;
    while (head < queue.length) {
      const fi = queue[head++];
      for (const { other, edge } of adj[fi]) {
        if (seen[other]) continue;
        seen[other] = 1;
        component.push(other);
        // 已确定的 fi 朝向（含其 flip 决策）与待定向的 other 沿共享边应反向。
        const sFi = directedSign(fi, edge, flipped[fi]);
        const sOtherStored = directedSign(other, edge, false);
        flipped[other] = sFi * sOtherStored > 0; // 同向 -> 翻转 other
        queue.push(other);
      }
    }
    // 用当前 flip 决策计算分量体积，负则整分量翻转。
    const saved = triangles.map((t, i) => (flipped[i] ? [t[0], t[2], t[1]] : t));
    const vol = signedVolume(mesh.pos, component.map((i) => saved[i]));
    if (vol < 0) for (const i of component) flipped[i] = !flipped[i];
  }

  let changed = false;
  for (let i = 0; i < F; i++) {
    if (!flipped[i]) continue;
    const t = triangles[i];
    triangles[i] = [t[0], t[2], t[1]];
    changed = true;
  }
  if (changed) {
    for (let i = 0; i < F; i++) faces[i].n = faceNormal(mesh.pos, triangles[i]);
  }
}

export function createMesh(rawPositions, rawTriangles, name = 'mesh') {
  const welded = weldPositions(rawPositions, rawTriangles);
  const pos = Float64Array.from(welded.positions);
  const triangles = welded.triangles.map((t) => [t[0], t[1], t[2]]);

  const faces = triangles.map((t) => ({ a: t[0], b: t[1], c: t[2], n: faceNormal(pos, t) }));

  // 边表：key = "u|v"（u<v），记录邻接面与二面角。
  const edgeMap = new Map();
  const addEdge = (u, v, fi) => {
    const a = Math.min(u, v);
    const b = Math.max(u, v);
    const key = `${a}|${b}`;
    let e = edgeMap.get(key);
    if (!e) {
      e = { id: edgeMap.size, key, u: a, v: b, faces: [], dihedral: 0, nonManifold: false };
      edgeMap.set(key, e);
    }
    if (!e.faces.includes(fi)) e.faces.push(fi);
  };
  triangles.forEach((t, fi) => {
    addEdge(t[0], t[1], fi);
    addEdge(t[1], t[2], fi);
    addEdge(t[2], t[0], fi);
  });

  const edges = [...edgeMap.values()];
  for (const e of edges) {
    if (e.faces.length > 2) e.nonManifold = true;
    let maxAngle = 0;
    for (let i = 0; i < e.faces.length; i++) {
      for (let j = i + 1; j < e.faces.length; j++) {
        const n1 = faces[e.faces[i]].n;
        const n2 = faces[e.faces[j]].n;
        const cosA = Math.max(-1, Math.min(1, dot(n1, n2)));
        maxAngle = Math.max(maxAngle, Math.acos(cosA));
      }
    }
    e.dihedral = maxAngle;
  }

  const mesh = {
    name,
    pos,
    triangles,
    faces,
    edges,
    vertexCount: pos.length / 3,
    bounds: computeBounds(pos),
  };
  orientConsistent(mesh);

  // 朝向修正后重算边的二面角（法向可能整体/分量翻转，但夹角不变；保险起见重算）。
  for (const e of edges) {
    let maxAngle = 0;
    for (let i = 0; i < e.faces.length; i++) {
      for (let j = i + 1; j < e.faces.length; j++) {
        const n1 = faces[e.faces[i]].n;
        const n2 = faces[e.faces[j]].n;
        const cosA = Math.max(-1, Math.min(1, dot(n1, n2)));
        maxAngle = Math.max(maxAngle, Math.acos(cosA));
      }
    }
    e.dihedral = maxAngle;
  }
  return mesh;
}

function computeBounds(pos) {
  const b = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
  for (let i = 0; i < pos.length / 3; i++) {
    for (let k = 0; k < 3; k++) {
      const v = pos[i * 3 + k];
      if (v < b.min[k]) b.min[k] = v;
      if (v > b.max[k]) b.max[k] = v;
    }
  }
  b.center = [
    (b.min[0] + b.max[0]) / 2,
    (b.min[1] + b.max[1]) / 2,
    (b.min[2] + b.max[2]) / 2,
  ];
  b.size = [b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]];
  b.radius = Math.hypot(b.size[0], b.size[1], b.size[2]) / 2 || 1;
  return b;
}

/** 按二面角阈值给出几何类别：boundary / hard（折边）/ coplanar（面内分割线）。 */
export function edgeGeometryClass(edge, creaseAngleDeg) {
  if (edge.faces.length < 2) return 'boundary';
  if (edge.nonManifold) return 'hard';
  return edge.dihedral >= (creaseAngleDeg * Math.PI) / 180 ? 'hard' : 'coplanar';
}

// ---------------------------------------------------------------------------
// 建模辅助
// ---------------------------------------------------------------------------

export class MeshBuilder {
  constructor() {
    this.positions = [];
    this.triangles = [];
    this._vmap = new Map();
  }

  vertex(x, y, z) {
    const key = `${x.toFixed(WELD_DECIMALS)}|${y.toFixed(WELD_DECIMALS)}|${z.toFixed(WELD_DECIMALS)}`;
    let i = this._vmap.get(key);
    if (i === undefined) {
      i = this.positions.length / 3;
      this._vmap.set(key, i);
      this.positions.push(x, y, z);
    }
    return i;
  }

  tri(a, b, c) {
    this.triangles.push([a, b, c]);
  }

  /** 四边形按 (p0,p1,p2) 与 (p0,p2,p3) 剖成两个三角形。 */
  quad(p0, p1, p2, p3) {
    this.tri(p0, p1, p2);
    this.tri(p0, p2, p3);
  }

  build(name) {
    return createMesh(this.positions, this.triangles, name);
  }
}

/** 简单多边形耳切三角化，输入 [x,y] 且为逆时针、无孔简单多边形；返回三角形索引三元组。 */
export function triangulatePolygonCCW(points) {
  const n = points.length;
  const idx = points.map((_, i) => i);
  const tris = [];
  const cross2 = (a, b, c) =>
    (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  const pointInTri = (p, a, b, c) => {
    const e = 1e-9;
    const d1 = cross2(a, b, p);
    const d2 = cross2(b, c, p);
    const d3 = cross2(c, a, p);
    const hasNeg = d1 < -e || d2 < -e || d3 < -e;
    const hasPos = d1 > e || d2 > e || d3 > e;
    return !(hasNeg && hasPos);
  };

  let guard = 0;
  while (idx.length > 3 && guard++ < n * n + 10) {
    let ear = -1;
    for (let i = 0; i < idx.length; i++) {
      const i0 = idx[(i - 1 + idx.length) % idx.length];
      const i1 = idx[i];
      const i2 = idx[(i + 1) % idx.length];
      const a = points[i0];
      const b = points[i1];
      const c = points[i2];
      if (cross2(a, b, c) <= 1e-9) continue; // 非凸/退化顶点
      let contains = false;
      for (const j of idx) {
        if (j === i0 || j === i1 || j === i2) continue;
        if (pointInTri(points[j], a, b, c)) {
          contains = true;
          break;
        }
      }
      if (!contains) {
        ear = i;
        tris.push([i0, i1, i2]);
        idx.splice(i, 1);
        break;
      }
    }
    if (ear === -1) {
      // 兜底：扇形剖分（对本工具的正交多边形不会走到）。
      for (let k = 1; k < idx.length - 1; k++) tris.push([idx[0], idx[k], idx[k + 1]]);
      idx.length = 0;
      break;
    }
  }
  if (idx.length === 3) tris.push([idx[0], idx[1], idx[2]]);
  return tris;
}

/**
 * 自带模型 1：阶梯块。
 * 侧面轮廓为三级台阶（XY 平面，Y 向上），沿 Z 挤出 depth=2。
 * 端面用耳切三角化（产生共面分割线），侧壁为四边形条带。
 */
export function createSteppedBlock() {
  const b = new MeshBuilder();
  const depth = 1;
  // 逆时针阶梯轮廓（x, y）。
  const profile = [
    [-3, 0],
    [3, 0],
    [3, 3],
    [1, 3],
    [1, 2],
    [-1, 2],
    [-1, 1],
    [-3, 1],
  ];
  const plus = profile.map(([x, y]) => b.vertex(x, y, depth));
  const minus = profile.map(([x, y]) => b.vertex(x, y, -depth));
  const capTris = triangulatePolygonCCW(profile);

  for (const [i, j, k] of capTris) {
    b.tri(plus[i], plus[j], plus[k]); // z=+1 端面，法向 +Z
    b.tri(minus[i], minus[k], minus[j]); // z=-1 端面，反向，法向 -Z
  }
  for (let i = 0; i < profile.length; i++) {
    const j = (i + 1) % profile.length;
    // 条带绕序使外法向指向轮廓右侧（实体外侧）。
    b.quad(plus[i], minus[i], minus[j], plus[j]);
  }
  return b.build('阶梯块 stepped-block');
}

/**
 * 自带模型 2：带孔件。
 * 6(X) × 4(Y) × 0.6(Z) 的矩形板，中心一个半径 0.9 的圆孔（孔轴沿 Z）。
 * 用角度采样环构造前后环面、外壁与孔壁，包含矩形四角方向，保证环段不跨角。
 */
export function createHoledPlate() {
  const b = new MeshBuilder();
  const W = 3;
  const H = 2;
  const R = 0.9;
  const t = 0.3;
  const N = 36;

  const angles = [];
  for (let k = 0; k < N; k++) angles.push((2 * Math.PI * k) / N);
  const corner = Math.atan2(H, W);
  for (const a of [corner, Math.PI - corner, Math.PI + corner, Math.PI * 2 - corner]) {
    angles.push(a);
  }
  angles.sort((a, c2) => a - c2);
  const uniq = [];
  for (const a of angles) {
    if (!uniq.length || Math.abs(a - uniq[uniq.length - 1]) > 1e-9) uniq.push(a);
  }
  const M = uniq.length;

  const FO = [];
  const BO = [];
  const FI = [];
  const BI = [];
  for (const th of uniq) {
    const co = Math.cos(th);
    const si = Math.sin(th);
    const tX = Math.abs(co) > 1e-12 ? W / Math.abs(co) : Infinity;
    const tY = Math.abs(si) > 1e-12 ? H / Math.abs(si) : Infinity;
    const r = Math.min(tX, tY);
    const ox = r * co;
    const oy = r * si;
    const ix = R * co;
    const iy = R * si;
    FO.push(b.vertex(ox, oy, t));
    BO.push(b.vertex(ox, oy, -t));
    FI.push(b.vertex(ix, iy, t));
    BI.push(b.vertex(ix, iy, -t));
  }

  for (let k = 0; k < M; k++) {
    const j = (k + 1) % M;
    b.quad(FO[k], FO[j], FI[j], FI[k]); // 前环面 z=+t（法向 +Z）
    b.quad(BO[k], BI[k], BI[j], BO[j]); // 后环面 z=-t（法向 -Z）
    b.quad(FO[k], BO[k], BO[j], FO[j]); // 外壁（外法向背离板中心）
    b.quad(FI[k], FI[j], BI[j], BI[k]); // 孔壁（法向指向孔轴）
  }
  return b.build('带孔件 holed-plate');
}

// ---------------------------------------------------------------------------
// 文件解析
// ---------------------------------------------------------------------------

export function parseOBJ(text, name = 'imported-obj') {
  const rawPos = [];
  const rawTri = [];
  const lines = text.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.split(/\s+/);
    if (parts[0] === 'v') {
      rawPos.push(Number(parts[1]) || 0, Number(parts[2]) || 0, Number(parts[3]) || 0);
    } else if (parts[0] === 'f') {
      const verts = [];
      for (let i = 1; i < parts.length; i++) {
        const token = parts[i].split('/')[0];
        let idx = parseInt(token, 10);
        if (!Number.isFinite(idx)) continue;
        if (idx < 0) idx = rawPos.length / 3 + idx; // OBJ 负索引相对当前顶点数
        else idx -= 1; // 1-based -> 0-based
        verts.push(idx);
      }
      for (let k = 1; k + 1 < verts.length; k++) {
        rawTri.push([verts[0], verts[k], verts[k + 1]]); // 多边形扇形三角化
      }
    }
  }
  if (!rawTri.length) throw new Error('OBJ 中没有可用的三角面（f 记录）');
  return createMesh(rawPos, rawTri, name);
}

export function parseSTL(data, name = 'imported-stl') {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  // 二进制 STL：80 字节头 + 每个三角面 50 字节；用尺寸与三角面数字段交叉验证。
  if (bytes.byteLength >= 84) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const count = view.getUint32(80, true);
    if (84 + count * 50 === bytes.byteLength) {
      const rawPos = [];
      const rawTri = [];
      let off = 84;
      for (let f = 0; f < count; f++) {
        off += 12; // 法向
        const base = rawPos.length / 3;
        for (let v = 0; v < 3; v++) {
          const x = view.getFloat32(off, true);
          const y = view.getFloat32(off + 4, true);
          const z = view.getFloat32(off + 8, true);
          off += 12;
          rawPos.push(x, y, z);
        }
        off += 2; // 属性字节
        rawTri.push([base, base + 1, base + 2]);
      }
      if (rawTri.length) return createMesh(rawPos, rawTri, name);
    }
  }
  // ASCII STL
  const text = new TextDecoder('utf-8').decode(bytes);
  if (!/solid[\s\S]*vertex/i.test(text)) {
    throw new Error('无法识别的 STL 数据（既不是合法二进制也不是 ASCII）');
  }
  const numbers = [];
  const re = /vertex\s+([-+0-9.eE]+)\s+([-+0-9.eE]+)\s+([-+0-9.eE]+)/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    numbers.push(Number(m[1]), Number(m[2]), Number(m[3]));
  }
  if (numbers.length < 9 || numbers.length % 9 !== 0) {
    throw new Error('ASCII STL 的 vertex 坐标数量不是 9 的倍数');
  }
  const rawPos = numbers.slice();
  const rawTri = [];
  for (let i = 0; i + 8 < numbers.length; i += 9) {
    const base = i / 3;
    rawTri.push([base, base + 1, base + 2]);
  }
  return createMesh(rawPos, rawTri, name);
}
