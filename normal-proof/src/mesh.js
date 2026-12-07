// 三角网格数据模型与面几何。
// 内部一律 0 基索引；面向用户的报告编号 = 索引 + 1。
import { add, cross, lengthSq, normalize, sub } from './vec3.js';

export const FACE_KIND_VALID = 'valid';
export const FACE_KIND_DEGENERATE = 'degenerate';

// 面积为 0（两点重合或三点共线）的三角面判定阈值，取模型包围盒尺寸的比例。
const DEGEN_EPS = 1e-12;

export function validatePositions(positions) {
  if (!Array.isArray(positions)) {
    throw new TypeError('positions 必须是顶点坐标数组');
  }
  positions.forEach((p, i) => {
    if (!Array.isArray(p) || p.length !== 3 || p.some((v) => !Number.isFinite(v))) {
      throw new TypeError(`顶点 #${i + 1} 坐标必须是三个有限数`);
    }
  });
}

function validateFace(face, vertexCount, index) {
  const indices = Array.isArray(face) ? face : face?.indices;
  if (!Array.isArray(indices) || indices.length !== 3) {
    throw new TypeError(`面 #${index + 1} 必须是三个顶点索引`);
  }
  for (const vi of indices) {
    if (!Number.isInteger(vi) || vi < 0 || vi >= vertexCount) {
      throw new RangeError(`面 #${index + 1} 含非法顶点索引 ${vi}`);
    }
  }
  if (new Set(indices).size !== 3) {
    throw new RangeError(`面 #${index + 1} 存在重复顶点索引`);
  }
}

// 构造网格。faces 可为 [a,b,c][] 或 { indices, material }[]。
// 保留顶点顺序、面顺序与材质；面的原始编号即其数组位置 +1。
export function createMesh(positions, faces, options = {}) {
  validatePositions(positions);
  if (!Array.isArray(faces)) {
    throw new TypeError('faces 必须是面数组');
  }
  faces.forEach((f, i) => validateFace(f, positions.length, i));

  const diagonals = positions.map((p) => lengthSq(p));
  const maxDiagonal = Math.max(1, ...diagonals);
  const degenerateTol = DEGEN_EPS * maxDiagonal;

  const outFaces = faces.map((f, faceIndex) => {
    const indices = Array.isArray(f) ? [...f] : [...f.indices];
    const [a, b, c] = indices.map((vi) => positions[vi]);
    const e1 = sub(b, a);
    const e2 = sub(c, a);
    const crossVec = cross(e1, e2);
    const doubleAreaSq = lengthSq(crossVec);
    const degenerate = doubleAreaSq <= degenerateTol;
    return {
      faceIndex,
      originalIndex: faceIndex + 1,
      indices,
      material: Array.isArray(f) ? null : (f.material ?? null),
      kind: degenerate ? FACE_KIND_DEGENERATE : FACE_KIND_VALID,
      normal: degenerate ? null : normalize(crossVec),
      area: degenerate ? 0 : 0.5 * Math.sqrt(doubleAreaSq),
      corners: null, // 由平滑分析填充
    };
  });

  return {
    positions: positions.map((p) => [...p]),
    faces: outFaces,
    hardEdges: normalizeHardEdges(options.hardEdges),
    name: options.name ?? 'mesh',
  };
}

// 硬边统一成排序后的 "min-max" 键集合，非法条目直接报错而非静默忽略。
export function edgeKey(a, b) {
  return a < b ? `${a}-${b}` : `${b}-${a}`;
}

export function normalizeHardEdges(hardEdges) {
  const set = new Set();
  if (!hardEdges) return set;
  if (!Array.isArray(hardEdges)) {
    throw new TypeError('hardEdges 必须是 [v0, v1][] 形式的数组');
  }
  for (const edge of hardEdges) {
    if (!Array.isArray(edge) || edge.length !== 2 ||
        !Number.isInteger(edge[0]) || !Number.isInteger(edge[1]) ||
        edge[0] === edge[1]) {
      throw new TypeError(`非法硬边: ${JSON.stringify(edge)}`);
    }
    set.add(edgeKey(edge[0], edge[1]));
  }
  return set;
}

export function faceEdges(face) {
  const [a, b, c] = face.indices;
  return [
    { a, b, key: edgeKey(a, b), corner: 2 }, // 边 ab 对顶角 c
    { a: b, b: c, key: edgeKey(b, c), corner: 0 }, // 边 bc 对顶角 a
    { a: c, b: a, key: edgeKey(c, a), corner: 1 }, // 边 ca 对顶角 b
  ];
}

export function faceCentroid(mesh, face) {
  const pts = face.indices.map((vi) => mesh.positions[vi]);
  return scale(add(add(pts[0], pts[1]), pts[2]), 1 / 3);
}

// 角点（face, cornerSlot 0..1..2）对应哪个顶点。
export function cornerVertex(face, slot) {
  return face.indices[slot];
}

export function degenerateFaceIndices(mesh) {
  return mesh.faces.filter((f) => f.kind === FACE_KIND_DEGENERATE).map((f) => f.faceIndex);
}
