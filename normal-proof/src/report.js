// 文本与结构化报告。所有面编号一律使用原始编号（索引 +1）。
import { FACE_KIND_DEGENERATE } from './mesh.js';
import { angleDeg, formatVec } from './vec3.js';
import { lambert } from './lighting.js';

export function buildReport(mesh, analysis, options = {}) {
  const degenerate = mesh.faces
    .filter((f) => f.kind === FACE_KIND_DEGENERATE)
    .map((f) => ({ originalIndex: f.originalIndex, indices: [...f.indices], material: f.material }));

  const edges = analysis.edges
    .map((e) => ({
      edge: [e.a, e.b],
      topology: e.topology,
      status: e.status,
      hard: e.hard,
      faces: e.faces.map((fi) => fi + 1),
      angleDeg: e.angleDeg === null ? null : (Array.isArray(e.angleDeg)
        ? e.angleDeg.map((v) => Number(v.toFixed(3)))
        : Number(e.angleDeg.toFixed(3))),
    }))
    .sort((a, b) => (a.edge[0] - b.edge[0]) || (a.edge[1] - b.edge[1]));

  const sectors = analysis.sectors
    .map((s) => ({
      sectorId: s.id,
      vertex: s.vertex + 1,
      faces: s.faceIndices.map((fi) => fi + 1),
      areaRatio: Number(s.areaRatio.toFixed(3)),
      disparity: s.disparity,
      areaWeightedNormal: s.areaWeightedNormal.map((v) => Number(v.toFixed(6))),
      equalWeightNormal: s.equalWeightNormal.map((v) => Number(v.toFixed(6))),
      weightedVsEqualAngleDeg: Number(angleDeg(s.areaWeightedNormal, s.equalWeightNormal).toFixed(3)),
    }))
    .sort((a, b) => a.sectorId - b.sectorId);

  return {
    name: mesh.name,
    thresholdDeg: analysis.thresholdDeg,
    disparityRatio: analysis.disparityRatio,
    stats: analysis.stats,
    degenerateFaces: degenerate,
    edges,
    nonManifoldEdges: edges.filter((e) => e.topology === 'non-manifold'),
    sectors,
    disparitySectors: sectors.filter((s) => s.disparity),
  };
}

export function formatReport(report) {
  const lines = [];
  lines.push(`# 法线校样报告 — ${report.name}`);
  lines.push(`阈值 ${report.thresholdDeg}°，面积悬殊比 ${report.disparityRatio}×`);
  lines.push('');
  lines.push('## 统计');
  for (const [key, value] of Object.entries(report.stats)) {
    lines.push(`- ${key}: ${value}`);
  }

  lines.push('');
  lines.push('## 退化面（原编号，导出时法线记空）');
  if (report.degenerateFaces.length === 0) {
    lines.push('- 无');
  } else {
    for (const d of report.degenerateFaces) {
      lines.push(`- 面 #${d.originalIndex} 顶点 [${d.indices.join(', ')}] 材质 ${d.material ?? '默认'}`);
    }
  }

  lines.push('');
  lines.push('## 边表（面编号为原编号）');
  const statusLabel = {
    smooth: '平滑',
    'break-angle': '超阈值断开',
    'break-hard': '硬边断开',
    'break-non-manifold': '三面共边断开',
    boundary: '边界',
  };
  for (const e of report.edges) {
    const angle = e.angleDeg === null
      ? '—'
      : Array.isArray(e.angleDeg)
        ? `夹角[${e.angleDeg.join(', ')}°]`
        : `夹角 ${e.angleDeg}°`;
    lines.push(
      `- 边 (${e.edge[0]},${e.edge[1]}) ${statusLabel[e.status] ?? e.status} ` +
      `拓扑=${e.topology} 面[${e.faces.join(', ')}] ${angle}`,
    );
  }

  lines.push('');
  lines.push('## 平滑扇区（顶点编号为原编号）');
  for (const s of report.sectors) {
    const flag = s.disparity ? '  ⚠ 面积悬殊' : '';
    lines.push(
      `- 扇区 #${s.sectorId} 顶点 ${s.vertex} 面[${s.faces.join(', ')}] ` +
      `面积比 ${s.areaRatio}× 两法线偏差 ${s.weightedVsEqualAngleDeg}°${flag}`,
    );
    lines.push(`    面积加权: ${formatVec(s.areaWeightedNormal)}`);
    lines.push(`    等权    : ${formatVec(s.equalWeightNormal)}`);
  }
  return lines.join('\n');
}

// 点选面时的“三个向量”对照：面法线 + 该面三个角点法线，以及各自亮度。
export function faceVectorInspection(mesh, analysis, faceIndex, lightDir, ambient = 0.15) {
  const face = mesh.faces[faceIndex];
  if (!face) return null;
  if (face.kind === FACE_KIND_DEGENERATE) {
    return {
      faceIndex,
      originalIndex: face.originalIndex,
      degenerate: true,
      message: '退化面无方向，角点法线记空，不参与着色',
    };
  }
  return {
    faceIndex,
    originalIndex: face.originalIndex,
    material: face.material,
    faceNormal: face.normal,
    faceBrightness: lambert(face.normal, lightDir, ambient),
    corners: face.corners.map((corner) => ({
      slot: corner.slot,
      vertex: corner.vertex + 1,
      sectorId: corner.sectorId,
      normal: corner.normal,
      equalWeightNormal: corner.equalWeightNormal,
      brightness: lambert(corner.normal, lightDir, ambient),
      equalWeightBrightness: lambert(corner.equalWeightNormal, lightDir, ambient),
      areaRatio: corner.areaRatio,
      disparity: corner.disparity,
    })),
  };
}

// 一条边两侧的角点法线与亮度对照，用于硬边校样。
export function edgeSideComparison(mesh, analysis, edgeKeyString, lightDir, ambient = 0.15) {
  const edge = analysis.edgeByKey.get(edgeKeyString);
  if (!edge || edge.faces.length !== 2) return null;
  const [fi0, fi1] = edge.faces;
  const cornerNormalsOnEdge = (fi) => {
    const face = mesh.faces[fi];
    return face.indices
      .map((vi, slot) => ({ vi, slot }))
      .filter(({ vi }) => vi === edge.a || vi === edge.b)
      .map(({ vi, slot }) => ({
        vertex: vi + 1,
        normal: face.corners[slot].normal,
        equalWeightNormal: face.corners[slot].equalWeightNormal,
        brightness: lambert(face.corners[slot].normal, lightDir, ambient),
      }));
  };
  const sideA = cornerNormalsOnEdge(fi0);
  const sideB = cornerNormalsOnEdge(fi1);
  return {
    edge: [edge.a, edge.b],
    status: edge.status,
    topology: edge.topology,
    angleDeg: edge.angleDeg,
    sideA: { face: fi0 + 1, corners: sideA },
    sideB: { face: fi1 + 1, corners: sideB },
  };
}
