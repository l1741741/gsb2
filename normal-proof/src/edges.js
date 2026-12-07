// 半边/边连通性构建：合法共享边、硬边、非流形（三面共边）判定。
import { edgeKey, faceEdges } from './mesh.js';

export const EDGE_MANIFOLD = 'manifold'; // 恰好两个面共享
export const EDGE_BOUNDARY = 'boundary'; // 只属于一个面
export const EDGE_NON_MANIFOLD = 'non-manifold'; // 三个或更多面共享

// 返回 edgeMap: key -> { key, a, b, faces: [{faceIndex, slot}], faceSet, topology }
// 只统计有效面；退化面没有可信方向，不参与邻接与平滑。
export function buildEdgeMap(mesh) {
  const edgeMap = new Map();
  for (const face of mesh.faces) {
    if (face.kind !== 'valid') continue;
    for (const edge of faceEdges(face)) {
      let entry = edgeMap.get(edge.key);
      if (!entry) {
        entry = { key: edge.key, a: Math.min(edge.a, edge.b), b: Math.max(edge.a, edge.b), faces: [] };
        edgeMap.set(edge.key, entry);
      }
      // 同一面内不会出现重复边（构造时已拒绝重复顶点）。
      entry.faces.push({ faceIndex: face.faceIndex, slot: edge.corner });
    }
  }
  for (const entry of edgeMap.values()) {
    entry.topology =
      entry.faces.length === 2 ? EDGE_MANIFOLD :
      entry.faces.length === 1 ? EDGE_BOUNDARY :
      EDGE_NON_MANIFOLD;
  }
  return edgeMap;
}

// 平滑分析使用的边判定结果。
// 只有“恰好两个有效面共享”的边才具备合法共享边资格；
// 硬边始终断开；三面共边（非流形）按要求标出并一律断开。
export function classifyEdges(mesh, edgeMap) {
  const result = new Map();
  for (const [key, entry] of edgeMap) {
    let status;
    if (entry.topology === EDGE_NON_MANIFOLD) {
      status = 'break-non-manifold';
    } else if (mesh.hardEdges.has(key)) {
      status = 'break-hard';
    } else if (entry.topology === EDGE_BOUNDARY) {
      status = 'boundary';
    } else {
      status = 'shared';
    }
    result.set(key, {
      key,
      topology: entry.topology,
      hard: mesh.hardEdges.has(key),
      status,
      faces: entry.faces.map((x) => x.faceIndex),
    });
  }
  return result;
}

// 每个有效面的邻接面：只通过具备合法共享边资格（shared）的边相连。
// 非流形边、硬边、边界边都不会建立邻接关系。
export function buildAdjacency(mesh, edgeClassification) {
  const neighbors = mesh.faces.map(() => []);
  for (const info of edgeClassification.values()) {
    if (info.status !== 'shared') continue;
    const [f0, f1] = info.faces;
    neighbors[f0].push({ faceIndex: f1, edgeKey: info.key });
    neighbors[f1].push({ faceIndex: f0, edgeKey: info.key });
  }
  return neighbors;
}

// 两个面是否共享一条“可跨过”的合法边（用于测试与界面查询）。
export function facesShareSmoothEdge(faceA, faceB, adjacency) {
  return adjacency[faceA].some((n) => n.faceIndex === faceB);
}
