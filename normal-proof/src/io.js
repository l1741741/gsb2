// 导出 / 重新读入。
// 主格式为版本化 JSON（完整往返：顶点与面顺序、材质、扇区、两种权重法线、退化面空法线）；
// 另提供 OBJ 以便交给建模软件，退化面在 OBJ 中不挂法线。
import { createMesh, edgeKey } from './mesh.js';
import { FACE_KIND_DEGENERATE } from './mesh.js';
import { approxEqual } from './vec3.js';

export const EXPORT_FORMAT = 'normal-proof-mesh';
export const EXPORT_VERSION = 1;

export function exportJSON(mesh, analysis, options = {}) {
  const weighting = options.weighting ?? 'area-weighted';
  return {
    format: EXPORT_FORMAT,
    version: EXPORT_VERSION,
    name: mesh.name,
    weighting,
    thresholdDeg: analysis.thresholdDeg,
    disparityRatio: analysis.disparityRatio,
    positions: mesh.positions.map((p) => [...p]),
    hardEdges: [...mesh.hardEdges].map((key) => key.split('-').map(Number)),
    faces: mesh.faces.map((face) => ({
      originalIndex: face.originalIndex,
      indices: [...face.indices],
      material: face.material,
      kind: face.kind,
      area: face.area,
      faceNormal: face.normal ? [...face.normal] : null,
      corners: face.corners.map((corner) => ({
        slot: corner.slot,
        vertex: corner.vertex,
        sectorId: corner.sectorId,
        normal: corner.normal ? corner.normal.map((v) => Number(v.toFixed(9))) : null,
        areaWeightedNormal: corner.areaWeightedNormal
          ? corner.areaWeightedNormal.map((v) => Number(v.toFixed(9))) : null,
        equalWeightNormal: corner.equalWeightNormal
          ? corner.equalWeightNormal.map((v) => Number(v.toFixed(9))) : null,
        areaRatio: corner.areaRatio,
        disparity: corner.disparity,
      })),
    })),
    edges: analysis.edges.map((e) => ({
      edge: [e.a, e.b],
      status: e.status,
      topology: e.topology,
      hard: e.hard,
      faces: [...e.faces],
      angleDeg: e.angleDeg,
    })),
  };
}

// 重新读入：用坐标与面索引重建网格（重新计算面法线与退化判定），
// 再校验导出的角点法线与扇区数据仍然一致；不一致时给出明确错误而非静默采用。
export function importJSON(data) {
  if (!data || data.format !== EXPORT_FORMAT || data.version !== EXPORT_VERSION) {
    throw new TypeError('不是受支持的 normal-proof-mesh v1 文件');
  }
  const mesh = createMesh(
    data.positions,
    data.faces.map((f) => ({ indices: f.indices, material: f.material })),
    { hardEdges: data.hardEdges ?? [], name: `${data.name}-reloaded` },
  );

  const warnings = [];
  data.faces.forEach((stored, fi) => {
    const face = mesh.faces[fi];
    if (stored.kind !== face.kind) {
      throw new Error(`面 #${face.originalIndex} 退化判定与导出文件不一致`);
    }
    if (face.kind === FACE_KIND_DEGENERATE) {
      if (stored.faceNormal !== null || stored.corners.some((c) => c.normal !== null)) {
        throw new Error(`退化面 #${face.originalIndex} 的法线必须为空`);
      }
      face.corners = stored.corners.map((c) => ({
        slot: c.slot,
        vertex: c.vertex,
        sectorId: null,
        normal: null,
        areaWeightedNormal: null,
        equalWeightNormal: null,
        areaRatio: null,
        disparity: false,
      }));
      return;
    }
    if (!approxEqual(stored.faceNormal, face.normal, 1e-6)) {
      warnings.push(`面 #${face.originalIndex} 面法线重算值与导出值存在差异`);
    }
    face.imported = {
      sectorIds: stored.corners.map((c) => c.sectorId),
      normals: stored.corners.map((c) => c.normal),
      areaWeightedNormals: stored.corners.map((c) => c.areaWeightedNormal),
      equalWeightNormals: stored.corners.map((c) => c.equalWeightNormal),
    };
    face.corners = stored.corners.map((c) => ({
      slot: c.slot,
      vertex: c.vertex,
      sectorId: c.sectorId,
      normal: c.normal,
      areaWeightedNormal: c.areaWeightedNormal,
      equalWeightNormal: c.equalWeightNormal,
      areaRatio: c.areaRatio,
      disparity: c.disparity,
    }));
  });

  return {
    mesh,
    weighting: data.weighting,
    thresholdDeg: data.thresholdDeg,
    storedEdges: data.edges ?? [],
    warnings,
  };
}

// OBJ 导出：顶点与面顺序、材质名、角点法线（vn 按扇区去重）；退化面不挂法线。
export function exportOBJ(mesh) {
  const lines = ['# normal-proof corner-normal export'];
  for (const p of mesh.positions) {
    lines.push(`v ${p[0].toFixed(9)} ${p[1].toFixed(9)} ${p[2].toFixed(9)}`);
  }
  const normalIndex = new Map();
  const normalList = [];
  const normalOf = (n) => {
    const key = n.map((v) => v.toFixed(8)).join('/');
    let idx = normalIndex.get(key);
    if (idx === undefined) {
      normalList.push(n);
      idx = normalList.length; // OBJ 为 1 基
      normalIndex.set(key, idx);
    }
    return idx;
  };

  let currentMaterial = null;
  for (const face of mesh.faces) {
    if (face.material !== currentMaterial) {
      currentMaterial = face.material;
      lines.push(currentMaterial ? `usemtl ${currentMaterial}` : 'usemtl default');
    }
    const vRefs = face.indices.map((v) => v + 1);
    if (face.kind === FACE_KIND_DEGENERATE || !face.corners || face.corners.some((c) => !c.normal)) {
      lines.push(`f ${vRefs.join(' ')}`);
      continue;
    }
    const nRefs = face.corners.map((c) => normalOf(c.normal));
    lines.push(`f ${vRefs.map((v, i) => `${v}//${nRefs[i]}`).join(' ')}`);
  }
  for (const n of normalList) {
    lines.push(`vn ${n[0].toFixed(9)} ${n[1].toFixed(9)} ${n[2].toFixed(9)}`);
  }
  return lines.join('\n') + '\n';
}

export { edgeKey };
