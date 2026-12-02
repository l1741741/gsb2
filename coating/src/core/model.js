// 把 JSON 网格描述符装配为运行时 MeshModel：
// 焊接 -> 边拓扑 -> 绕向一致化 -> 实例变换 -> 面几何 -> 分组/标注 -> 拓扑问题清单。

import {
  trsMat4, transformPoint, bboxOfPoints,
} from './math.js';
import { normalizeUnit, unitToMeter } from './units.js';
import {
  weldPositions, buildEdgeTopology, orientConsistently,
  computeFaceGeometry, detectVertexContacts, edgeKey,
} from './topology.js';

export const SELECTION_FORMAT = 'cast-coating-selection/1';
export const MESH_FORMAT = 'cast-coating-mesh/1';

// FNV-1a 32 位指纹：用于选区文件与当前模型的匹配校验。
export function fnv1aHex(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

// 对描述符中决定几何的部分求指纹（忽略 name/description 等元数据）。
export function fingerprintDescriptor(doc) {
  const parts = [
    MESH_FORMAT,
    String(doc.units ?? ''),
    JSON.stringify(doc.positions ?? null),
    JSON.stringify(doc.indices ?? null),
    JSON.stringify(doc.geometry ?? null),
    JSON.stringify(doc.geometries ?? null),
    JSON.stringify(doc.instances ?? null),
    JSON.stringify(doc.nodes ?? null),
    JSON.stringify(doc.transform ?? null),
  ];
  return fnv1aHex(parts.join('|'));
}

function toFloat64(values) {
  if (values instanceof Float64Array) return values;
  return Float64Array.from(values ?? []);
}

function toUint32(values) {
  if (values instanceof Uint32Array) return values;
  return Uint32Array.from(values ?? []);
}

// 把一个“几何 + 节点参数”装配成运行时 Node。
function buildNode({ id, name, rawPositions, rawIndices, descriptor, nodeSpec, geom, unit }) {
  const weldTolerance = nodeSpec.weldTolerance ?? descriptor.weldTolerance ?? 0;
  const welded = weldPositions(rawPositions, rawIndices, weldTolerance);
  const positions = welded.positions;
  const indices = welded.indices;

  // 先建拓扑用于绕向传播；翻转可能改变面内边槽顺序，因此定向后重建拓扑。
  const topologyBeforeOrient = buildEdgeTopology(positions, indices);
  const flipped = orientConsistently(indices, topologyBeforeOrient);
  const topology = buildEdgeTopology(positions, indices);

  const transformSpec = nodeSpec.transform ?? descriptor.transform ?? {};
  const matrix = trsMat4(transformSpec);
  const vertexCount = positions.length / 3;
  const worldPositions = new Float64Array(vertexCount * 3);
  for (let v = 0; v < vertexCount; v++) {
    const p = transformPoint(matrix, positions[v * 3], positions[v * 3 + 1], positions[v * 3 + 2]);
    worldPositions[v * 3] = p[0];
    worldPositions[v * 3 + 1] = p[1];
    worldPositions[v * 3 + 2] = p[2];
  }

  const faceCount = indices.length / 3;
  const faceGeom = computeFaceGeometry(worldPositions, indices);

  // 原始面反查：每个三角面所属的原始多边形序号（OBJ 四边形 triangulate 后会共享）。
  const sourceFaces = nodeSpec.sourceFaces
    ? Int32Array.from(nodeSpec.sourceFaces)
    : geom?.sourceFaces
      ? Int32Array.from(geom.sourceFaces)
      : descriptor.sourceFaces
        ? Int32Array.from(descriptor.sourceFaces)
        : Int32Array.from({ length: faceCount }, (_, f) => f);
  if (sourceFaces.length !== faceCount) {
    // 长度不匹配时退化为三角面自身序号，保证索引安全。
    for (let f = 0; f < faceCount; f++) sourceFaces[f] = f;
  }

  const faceLabels = nodeSpec.faceLabels ?? geom?.faceLabels ?? descriptor.faceLabels ?? null;

  // 分组：groups = [{ id, name, faces: [三角面序号...] }]
  const groupDefs = nodeSpec.groups ?? descriptor.groups ?? [];
  const groups = groupDefs.map((g, i) => ({
    id: g.id ?? `group-${i}`,
    name: g.name ?? g.id ?? `分组 ${i + 1}`,
    faces: Array.from(g.faces ?? []),
  }));
  const faceGroup = new Int32Array(faceCount).fill(-1);
  groups.forEach((g, gi) => {
    for (const f of g.faces) {
      if (Number.isInteger(f) && f >= 0 && f < faceCount) faceGroup[f] = gi;
    }
  });

  // 标注边界：顶点索引对 -> 规范边键集合。
  const annotationEdges = new Set();
  const annoPairs = nodeSpec.annotationEdges ?? descriptor.annotationEdges ?? [];
  for (const pair of annoPairs) {
    if (Array.isArray(pair) && pair.length === 2 && Number.isInteger(pair[0]) && Number.isInteger(pair[1])) {
      const a = welded.remap[pair[0]] ?? pair[0];
      const b = welded.remap[pair[1]] ?? pair[1];
      if (a >= 0 && b >= 0 && a < vertexCount && b < vertexCount) {
        annotationEdges.add(edgeKey(a, b, vertexCount));
      }
    }
  }
  // 坐标形式的标注边（sidecar）：吸附到最近顶点。
  const annoPoints = nodeSpec.annotationEdgePoints ?? descriptor.annotationEdgePoints ?? [];
  const bounds = bboxOfPoints(worldPositions);
  const snapTol = Math.max(bounds.diag * 1e-6, 1e-9);
  for (const pair of annoPoints) {
    if (!Array.isArray(pair) || pair.length !== 2) continue;
    const endpoints = [];
    for (const p of pair) {
      let best = -1;
      let bestD = Infinity;
      for (let v = 0; v < vertexCount; v++) {
        const dx = worldPositions[v * 3] - p[0];
        const dy = worldPositions[v * 3 + 1] - p[1];
        const dz = worldPositions[v * 3 + 2] - p[2];
        const d = Math.hypot(dx, dy, dz);
        if (d < bestD) { bestD = d; best = v; }
      }
      if (best >= 0 && bestD <= snapTol * 10) endpoints.push(best);
    }
    if (endpoints.length === 2) annotationEdges.add(edgeKey(endpoints[0], endpoints[1], vertexCount));
  }

  const contactsMap = detectVertexContacts(worldPositions, indices, topology);
  const vertexContacts = [...contactsMap.entries()].map(([vertex, info]) => ({
    vertex,
    components: info.components,
    world: [worldPositions[vertex * 3], worldPositions[vertex * 3 + 1], worldPositions[vertex * 3 + 2]],
  }));

  const nonManifoldEdges = [];
  const boundaryEdges = [];
  for (const edge of topology.edges) {
    const wa = [worldPositions[edge.a * 3], worldPositions[edge.a * 3 + 1], worldPositions[edge.a * 3 + 2]];
    const wb = [worldPositions[edge.b * 3], worldPositions[edge.b * 3 + 1], worldPositions[edge.b * 3 + 2]];
    const rec = {
      nodeId: id, edgeId: edge.id, key: edge.key, a: edge.a, b: edge.b,
      count: edge.faces.length, kind: edge.kind, worldA: wa, worldB: wb,
      length: Math.hypot(wa[0] - wb[0], wa[1] - wb[1], wa[2] - wb[2]),
    };
    if (edge.kind === 'nonmanifold') nonManifoldEdges.push(rec);
    if (edge.kind === 'boundary') boundaryEdges.push(rec);
  }

  return {
    id,
    name: nodeSpec.name ?? descriptor.name ?? id,
    unit,
    unitToMeter: unitToMeter(unit),
    localPositions: positions,
    indices,
    sourceFaces,
    faceLabels: faceLabels ? Array.from(faceLabels) : null,
    faceCount,
    vertexCount,
    topology,
    edges: topology.edges,
    faceEdgeIds: topology.faceEdgeIds,
    worldPositions,
    normals: faceGeom.normals,
    faceArea: faceGeom.areas,
    faceCentroid: faceGeom.centroids,
    matrix,
    groups,
    faceGroup,
    annotationEdges,
    vertexContacts,
    nonManifoldEdges,
    boundaryEdges,
    flippedWinding: flipped,
  };
}

// 主入口：descriptor 可以是扁平单节点，也可以是 geometry/instances 或 geometries/nodes。
export function createModel(descriptor) {
  if (!descriptor || typeof descriptor !== 'object') {
    throw new TypeError('网格描述符必须是对象');
  }
  const unit = normalizeUnit(descriptor.units) ?? 'mm';
  const modelName = descriptor.name ?? '未命名模型';

  const nodeSpecs = [];

  if (Array.isArray(descriptor.nodes) && descriptor.nodes.length > 0) {
    // 多几何 + 多节点引用
    const geomById = new Map((descriptor.geometries ?? []).map((g) => [g.id, g]));
    for (const node of descriptor.nodes) {
      const geom = geomById.get(node.geometry) ?? node;
      nodeSpecs.push({
        id: node.id ?? node.geometry ?? `node-${nodeSpecs.length}`,
        name: node.name,
        transform: node.transform,
        groups: node.groups,
        annotationEdges: node.annotationEdges,
        annotationEdgePoints: node.annotationEdgePoints,
        weldTolerance: node.weldTolerance,
        _geom: geom,
      });
    }
  } else if (descriptor.geometry && Array.isArray(descriptor.instances) && descriptor.instances.length > 0) {
    const geom = descriptor.geometry;
    for (const inst of descriptor.instances) {
      nodeSpecs.push({
        id: inst.id ?? `instance-${nodeSpecs.length}`,
        name: inst.name ?? inst.id ?? `实例 ${nodeSpecs.length + 1}`,
        transform: inst.transform,
        groups: inst.groups,
        annotationEdges: inst.annotationEdges,
        annotationEdgePoints: inst.annotationEdgePoints,
        weldTolerance: inst.weldTolerance,
        _geom: geom,
      });
    }
  } else {
    nodeSpecs.push({
      id: 'main',
      name: descriptor.name ?? '主体',
      transform: descriptor.transform,
      groups: descriptor.groups,
      annotationEdges: descriptor.annotationEdges,
      annotationEdgePoints: descriptor.annotationEdgePoints,
      weldTolerance: descriptor.weldTolerance,
      _geom: descriptor,
    });
  }

  const nodes = nodeSpecs.map((spec) => {
    const g = spec._geom;
    return buildNode({
      id: spec.id,
      name: spec.name,
      rawPositions: toFloat64(g.positions),
      rawIndices: toUint32(g.indices),
      descriptor,
      nodeSpec: spec,
      geom: g,
      unit,
    });
  });

  const allWorld = [];
  for (const n of nodes) allWorld.push(n.worldPositions);
  const merged = new Float64Array(allWorld.reduce((s, a) => s + a.length, 0));
  let offset = 0;
  for (const a of allWorld) { merged.set(a, offset); offset += a.length; }
  const bounds = bboxOfPoints(merged);

  const model = {
    format: MESH_FORMAT,
    name: modelName,
    description: descriptor.description ?? '',
    units: unit,
    unitToMeter: unitToMeter(unit),
    nodes,
    nodeById: new Map(nodes.map((n) => [n.id, n])),
    bounds,
    fingerprint: fingerprintDescriptor(descriptor),
    descriptor,
  };

  model.totalArea = nodes.reduce((s, n) => {
    let a = 0;
    for (let f = 0; f < n.faceCount; f++) a += n.faceArea[f];
    return s + a;
  }, 0);
  model.totalFaces = nodes.reduce((s, n) => s + n.faceCount, 0);
  model.nonManifoldEdges = nodes.flatMap((n) => n.nonManifoldEdges);
  model.boundaryEdges = nodes.flatMap((n) => n.boundaryEdges);
  model.vertexContacts = nodes.flatMap((n) => n.vertexContacts.map((c) => ({ ...c, nodeId: n.id })));
  model.boundaryEdgeCount = model.boundaryEdges.length;
  model.annotationEdgeCount = nodes.reduce((s, n) => s + n.annotationEdges.size, 0);

  return model;
}

export function resolveSeed(model, seed) {
  if (!seed) throw new Error('缺少起始面');
  let nodeId = seed.node ?? seed.nodeId;
  if (nodeId === undefined || nodeId === null) {
    if (model.nodes.length === 1) nodeId = model.nodes[0].id;
    else throw new Error('多节点模型的起始面必须指定 node');
  }
  const node = model.nodeById.get(nodeId);
  if (!node) throw new Error(`未知节点: ${nodeId}`);
  let face = seed.face;
  if (face === undefined && seed.label) {
    if (!node.faceLabels) throw new Error(`节点 ${nodeId} 没有面标签`);
    face = node.faceLabels.findIndex((l) => l === seed.label || (typeof l === 'string' && l.endsWith(seed.label)));
    if (face < 0) throw new Error(`节点 ${nodeId} 找不到标签 ${seed.label}`);
  }
  if (!Number.isInteger(face) || face < 0 || face >= node.faceCount) {
    throw new Error(`起始面序号越界: ${nodeId}#${face}`);
  }
  return { nodeId: node.id, face };
}
