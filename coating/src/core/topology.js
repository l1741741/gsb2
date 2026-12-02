// 网格拓扑：顶点焊接、边 -> 面 邻接表、非流形边/顶点检测、绕向一致性传播。
//
// 关键语义（对应任务要求 2）：
//   - 面与面的扩展连通只认【共享边】（两个顶点），仅共享一个顶点的两片部件
//     在边图上不相邻，泛洪不会串过去。
//   - 边按规范顶点对 (min,max) 建键；边关联面数 1 = 边界边，2 = 流形内部边，
//     >=3 = 非流形边。

import { cross3, sub3 } from './math.js';

export function edgeKey(a, b, vertexCount) {
  const lo = a < b ? a : b;
  const hi = a < b ? b : a;
  return lo * vertexCount + hi;
}

// 焊接坐标重合（或量化后重合）的顶点。
// tolerance <= 0 时按浮点数精确坐标焊接；>0 时按 tolerance 网格量化。
// 返回 { positions: Float64Array, indices: Uint32Array, remap: Int32Array }。
export function weldPositions(positionArray, indexArray, tolerance = 0) {
  const src = positionArray instanceof Float64Array ? positionArray : Float64Array.from(positionArray);
  const srcIndices = indexArray instanceof Uint32Array ? indexArray : Uint32Array.from(indexArray);
  const vertexCount = src.length / 3;
  const remap = new Int32Array(vertexCount);
  const map = new Map();
  const outPositions = [];
  let next = 0;

  const keyOf = (x, y, z) => {
    if (tolerance > 0) {
      return `${Math.round(x / tolerance)}|${Math.round(y / tolerance)}|${Math.round(z / tolerance)}`;
    }
    return `${x}|${y}|${z}`;
  };

  for (let i = 0; i < vertexCount; i++) {
    const x = src[i * 3];
    const y = src[i * 3 + 1];
    const z = src[i * 3 + 2];
    const key = keyOf(x, y, z);
    let mapped = map.get(key);
    if (mapped === undefined) {
      mapped = next++;
      map.set(key, mapped);
      outPositions.push(x, y, z);
    }
    remap[i] = mapped;
  }

  const outIndices = new Uint32Array(srcIndices.length);
  for (let i = 0; i < srcIndices.length; i++) outIndices[i] = remap[srcIndices[i]];

  return {
    positions: Float64Array.from(outPositions),
    indices: outIndices,
    remap,
    originalVertexCount: vertexCount,
    weldedVertexCount: next,
  };
}

// 构建边拓扑。
// 返回 { edges: Edge[], edgeByKey: Map<key, Edge>, faceEdges: Int32Array? }
// Edge = { key, a, b, faces: number[] }（faces 为三角面序号）。
export function buildEdgeTopology(positions, indices) {
  const vertexCount = positions.length / 3;
  const faceCount = indices.length / 3;
  const edgeByKey = new Map();
  const edges = [];
  // 每个面的三条边对应的 edge 序号（edge 数组下标），按三角形边顺序。
  const faceEdgeIds = new Int32Array(faceCount * 3);

  const getEdge = (a, b) => {
    const key = edgeKey(a, b, vertexCount);
    let edge = edgeByKey.get(key);
    if (!edge) {
      edge = { id: edges.length, key, a: a < b ? a : b, b: a < b ? b : a, faces: [] };
      edgeByKey.set(key, edge);
      edges.push(edge);
    }
    return edge;
  };

  for (let f = 0; f < faceCount; f++) {
    const i0 = indices[f * 3];
    const i1 = indices[f * 3 + 1];
    const i2 = indices[f * 3 + 2];
    const pairs = [[i0, i1], [i1, i2], [i2, i0]];
    for (let e = 0; e < 3; e++) {
      const edge = getEdge(pairs[e][0], pairs[e][1]);
      edge.faces.push(f);
      faceEdgeIds[f * 3 + e] = edge.id;
    }
  }

  for (const edge of edges) {
    if (edge.faces.length === 1) edge.kind = 'boundary';
    else if (edge.faces.length === 2) edge.kind = 'manifold';
    else edge.kind = 'nonmanifold';
  }

  return { edges, edgeByKey, faceEdgeIds, vertexCount, faceCount };
}

// 统计每个顶点的“面星”中，通过共享边连接的分量数。
// 分量 > 1 表示多个部件仅在该顶点接触（非流形顶点）。
// 返回 Map<vertexIndex, { components: number, faces: number[] }>。
export function detectVertexContacts(positions, indices, topology) {
  const { edges } = topology;
  const vertexFaceSet = new Map();
  const faceCount = indices.length / 3;
  for (let f = 0; f < faceCount; f++) {
    for (let k = 0; k < 3; k++) {
      const v = indices[f * 3 + k];
      let set = vertexFaceSet.get(v);
      if (!set) {
        set = new Set();
        vertexFaceSet.set(v, set);
      }
      set.add(f);
    }
  }

  // 并查集：把共享同一条边的面合并。
  const parent = new Int32Array(faceCount);
  for (let i = 0; i < faceCount; i++) parent[i] = i;
  const find = (x) => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]];
      x = parent[x];
    }
    return x;
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };

  for (const edge of edges) {
    const fs = edge.faces;
    for (let i = 1; i < fs.length; i++) union(fs[0], fs[i]);
  }

  const contacts = new Map();
  for (const [v, faceSet] of vertexFaceSet) {
    const roots = new Set();
    for (const f of faceSet) roots.add(find(f));
    if (roots.size > 1) {
      contacts.set(v, { components: roots.size, faces: [...faceSet] });
    }
  }
  return contacts;
}

// 传播三角形绕向，使共享边（恰有两个关联面）的两个面在该边上方向相反。
// 这样即使生成/导入的网格有个别面翻转，相邻面法向夹角仍然可信。
// 直接原地修改 indices（翻转三角形的后两个顶点）。返回翻转面数。
// 注意：调用方应在本函数之后【重新构建拓扑】，因为翻转会改变面内边槽顺序。
export function orientConsistently(indices, topology) {
  const { edgeByKey, vertexCount } = topology;
  const faceCount = indices.length / 3;
  const oriented = new Uint8Array(faceCount);
  let flipped = 0;

  // 读取某个面当前（可能已被翻转）的三条有向边，并映射到拓扑边记录。
  const liveEdgesOfFace = (f) => {
    const base = f * 3;
    const tri = [indices[base], indices[base + 1], indices[base + 2]];
    const slotPairs = [[tri[0], tri[1]], [tri[1], tri[2]], [tri[2], tri[0]]];
    return slotPairs.map(([a, b]) => ({ a, b, edge: edgeByKey.get(edgeKey(a, b, vertexCount)) }));
  };

  const flipFace = (f) => {
    const i1 = indices[f * 3 + 1];
    indices[f * 3 + 1] = indices[f * 3 + 2];
    indices[f * 3 + 2] = i1;
    flipped++;
  };

  for (let seed = 0; seed < faceCount; seed++) {
    if (oriented[seed]) continue;
    oriented[seed] = 1;
    const queue = [seed];
    while (queue.length) {
      const f = queue.pop();
      for (const live of liveEdgesOfFace(f)) {
        const edge = live.edge;
        if (!edge || edge.faces.length !== 2) continue; // 非流形/边界边不做绕向约束
        const neighbor = edge.faces[0] === f ? edge.faces[1] : edge.faces[0];
        if (neighbor === f) continue;

        const neighborSlot = liveEdgesOfFace(neighbor).find((s) => s.edge === edge);
        if (!neighborSlot) continue;
        // 一致绕向要求两个面沿共享边的遍历方向相反；相同则翻转邻居。
        const sameDirection = neighborSlot.a === live.a && neighborSlot.b === live.b;

        if (!oriented[neighbor]) {
          if (sameDirection) flipFace(neighbor);
          oriented[neighbor] = 1;
          queue.push(neighbor);
        }
      }
    }
  }
  return flipped;
}

// 计算每个三角面的世界法向、面积（声明单位²）与质心。
// positionsWorld 为已施加节点变换的顶点坐标。
export function computeFaceGeometry(positionsWorld, indices) {
  const faceCount = indices.length / 3;
  const normals = new Float64Array(faceCount * 3);
  const areas = new Float64Array(faceCount);
  const centroids = new Float64Array(faceCount * 3);
  for (let f = 0; f < faceCount; f++) {
    const ia = indices[f * 3] * 3;
    const ib = indices[f * 3 + 1] * 3;
    const ic = indices[f * 3 + 2] * 3;
    const a = [positionsWorld[ia], positionsWorld[ia + 1], positionsWorld[ia + 2]];
    const b = [positionsWorld[ib], positionsWorld[ib + 1], positionsWorld[ib + 2]];
    const c = [positionsWorld[ic], positionsWorld[ic + 1], positionsWorld[ic + 2]];
    const n = cross3(sub3(b, a), sub3(c, a));
    const area = Math.hypot(n[0], n[1], n[2]) * 0.5;
    normals[f * 3] = n[0];
    normals[f * 3 + 1] = n[1];
    normals[f * 3 + 2] = n[2];
    areas[f] = area;
    centroids[f * 3] = (a[0] + b[0] + c[0]) / 3;
    centroids[f * 3 + 1] = (a[1] + b[1] + c[1]) / 3;
    centroids[f * 3 + 2] = (a[2] + b[2] + c[2]) / 3;
  }
  return { normals, areas, centroids };
}
