// 平滑扇区分析与角点法线生成。
//
// 规则（对应需求 1、2）：
// - 只有恰好两个有效面共享的边才是“合法共享边”，阈值只对这类边生效；
// - 硬边表中的边始终断开；三个及以上面共边（非流形）标出并一律断开；
// - 只在一个顶点接触的零件不共享边，天然落在不同扇区，不会互相拉偏；
// - 同一顶点的不同扇区各自拥有独立法线；
// - 每个扇区同时给出面积加权与等权两套法线，面积悬殊时可对照明暗偏向。
import { angleDeg, normalize } from './vec3.js';
import { buildAdjacency, buildEdgeMap, classifyEdges } from './edges.js';
import { FACE_KIND_DEGENERATE } from './mesh.js';

export const NORMAL_WEIGHTED = 'area-weighted';
export const NORMAL_EQUAL = 'equal-weight';
export const DEFAULT_THRESHOLD_DEG = 30;
export const DEFAULT_DISPARITY_RATIO = 4;

// 计算每条合法共享边两侧面法线的夹角（度）。
function edgeAngles(mesh, edgeMap) {
  const angles = new Map();
  for (const [key, entry] of edgeMap) {
    if (entry.faces.length < 2) continue;
    const normals = entry.faces.map(({ faceIndex }) => mesh.faces[faceIndex].normal);
    const pairwise = [];
    for (let i = 0; i < normals.length; i++) {
      for (let j = i + 1; j < normals.length; j++) {
        pairwise.push(angleDeg(normals[i], normals[j]));
      }
    }
    angles.set(key, pairwise.length === 1 ? pairwise[0] : pairwise);
  }
  return angles;
}

function averageNormal(normals, weights) {
  const acc = [0, 0, 0];
  for (let i = 0; i < normals.length; i++) {
    const w = weights ? weights[i] : 1;
    acc[0] += normals[i][0] * w;
    acc[1] += normals[i][1] * w;
    acc[2] += normals[i][2] * w;
  }
  return normalize(acc);
}

// 主入口。返回完整分析结果，不修改入参网格的面顺序与材质。
export function analyzeSmoothing(mesh, options = {}) {
  const thresholdDeg = options.thresholdDeg ?? DEFAULT_THRESHOLD_DEG;
  const disparityRatio = options.disparityRatio ?? DEFAULT_DISPARITY_RATIO;
  if (!Number.isFinite(thresholdDeg) || thresholdDeg < 0 || thresholdDeg > 180) {
    throw new RangeError('thresholdDeg 必须在 0..180 度之间');
  }

  const edgeMap = buildEdgeMap(mesh);
  const baseClassification = classifyEdges(mesh, edgeMap);
  const angles = edgeAngles(mesh, edgeMap);

  // 阈值只作用于具备合法共享边资格的边。
  const edges = [];
  const edgeByKey = new Map();
  for (const info of baseClassification.values()) {
    const record = {
      key: info.key,
      a: edgeMap.get(info.key).a,
      b: edgeMap.get(info.key).b,
      topology: info.topology,
      hard: info.hard,
      status: info.status,
      faces: [...info.faces],
      angleDeg: angles.get(info.key) ?? null,
    };
    if (record.status === 'shared') {
      record.status = record.angleDeg > thresholdDeg ? 'break-angle' : 'smooth';
    }
    edges.push(record);
    edgeByKey.set(record.key, record);
  }

  // 仅由 smooth 边构成的邻接关系。
  const smoothAdjacency = mesh.faces.map(() => []);
  for (const record of edges) {
    if (record.status !== 'smooth') continue;
    const [f0, f1] = record.faces;
    smoothAdjacency[f0].push({ faceIndex: f1, edgeKey: record.key });
    smoothAdjacency[f1].push({ faceIndex: f0, edgeKey: record.key });
  }

  // 收集每个顶点周围的有效面。
  const facesAtVertex = new Map();
  for (const face of mesh.faces) {
    if (face.kind === FACE_KIND_DEGENERATE) continue;
    for (const vi of face.indices) {
      let list = facesAtVertex.get(vi);
      if (!list) {
        list = [];
        facesAtVertex.set(vi, list);
      }
      list.push(face.faceIndex);
    }
  }

  // 逐顶点做局部 BFS：两个面只有在共享一条包含该顶点的 smooth 边时才同属一个扇区。
  const sectors = [];
  const cornerSector = new Map(); // "faceIndex:slot" -> sectorId
  let sectorSeq = 0;

  for (const [vertex, faceIndices] of [...facesAtVertex.entries()].sort((a, b) => a[0] - b[0])) {
    const seen = new Set();
    for (const start of faceIndices) {
      if (seen.has(start)) continue;
      const queue = [start];
      seen.add(start);
      const memberFaces = [];
      while (queue.length) {
        const fi = queue.shift();
        memberFaces.push(fi);
        for (const next of smoothAdjacency[fi]) {
          const edge = edgeByKey.get(next.edgeKey);
          if (seen.has(next.faceIndex)) continue;
          if (!faceIndices.includes(next.faceIndex)) continue;
          // 邻接边必须包含当前顶点，保证只是“绕该顶点”的扇区合并。
          if (edge.a !== vertex && edge.b !== vertex) continue;
          seen.add(next.faceIndex);
          queue.push(next.faceIndex);
        }
      }

      const memberNormals = memberFaces.map((fi) => mesh.faces[fi].normal);
      const areas = memberFaces.map((fi) => mesh.faces[fi].area);
      const minArea = Math.min(...areas);
      const maxArea = Math.max(...areas);
      const sector = {
        id: sectorSeq++,
        vertex,
        faceIndices: memberFaces.sort((a, b) => a - b),
        areas,
        areaWeightedNormal: averageNormal(memberNormals, areas),
        equalWeightNormal: averageNormal(memberNormals, null),
        minArea,
        maxArea,
        areaRatio: minArea > 0 ? maxArea / minArea : Infinity,
        disparity: memberFaces.length >= 2 && maxArea / minArea >= disparityRatio,
      };
      sectors.push(sector);

      for (const fi of sector.faceIndices) {
        const slot = mesh.faces[fi].indices.indexOf(vertex);
        cornerSector.set(`${fi}:${slot}`, sector.id);
      }
    }
  }

  // 把扇区法线写回每个有效面的三个角点；退化面角点法线记空。
  for (const face of mesh.faces) {
    if (face.kind === FACE_KIND_DEGENERATE) {
      face.corners = face.indices.map((vertex, slot) => ({
        slot,
        vertex,
        sectorId: null,
        normal: null,
      }));
      continue;
    }
    face.corners = face.indices.map((vertex, slot) => {
      const sectorId = cornerSector.get(`${face.faceIndex}:${slot}`);
      const sector = sectors[sectorId];
      return {
        slot,
        vertex,
        sectorId,
        normal: sector.areaWeightedNormal,
        equalWeightNormal: sector.equalWeightNormal,
        areaWeightedNormal: sector.areaWeightedNormal,
        areaRatio: sector.areaRatio,
        disparity: sector.disparity,
      };
    });
  }

  const stats = {
    vertexCount: mesh.positions.length,
    faceCount: mesh.faces.length,
    validFaceCount: mesh.faces.filter((f) => f.kind !== FACE_KIND_DEGENERATE).length,
    degenerateFaceCount: mesh.faces.filter((f) => f.kind === FACE_KIND_DEGENERATE).length,
    sectorCount: sectors.length,
    smoothEdgeCount: edges.filter((e) => e.status === 'smooth').length,
    angleBreakCount: edges.filter((e) => e.status === 'break-angle').length,
    hardEdgeCount: edges.filter((e) => e.status === 'break-hard').length,
    nonManifoldCount: edges.filter((e) => e.status === 'break-non-manifold').length,
    boundaryCount: edges.filter((e) => e.status === 'boundary').length,
    disparitySectorCount: sectors.filter((s) => s.disparity).length,
  };

  return {
    thresholdDeg,
    disparityRatio,
    edgeMap,
    edges,
    edgeByKey,
    smoothAdjacency,
    sectors,
    cornerSector,
    stats,
  };
}

// 切换角点法线使用面积加权还是等权（不重新跑扇区划分）。
export function applyCornerNormalMode(mesh, analysis, mode) {
  if (mode !== NORMAL_WEIGHTED && mode !== NORMAL_EQUAL) {
    throw new TypeError(`未知法线模式 ${mode}`);
  }
  for (const face of mesh.faces) {
    if (face.kind === FACE_KIND_DEGENERATE) continue;
    for (const corner of face.corners) {
      const sector = analysis.sectors[corner.sectorId];
      corner.normal = mode === NORMAL_WEIGHTED
        ? sector.areaWeightedNormal
        : sector.equalWeightNormal;
    }
  }
}

export function cornerNormalOf(mesh, faceIndex, slot) {
  const face = mesh.faces[faceIndex];
  if (!face || face.kind === FACE_KIND_DEGENERATE) return null;
  return face.corners[slot].normal;
}
