import test from 'node:test';
import assert from 'node:assert/strict';
import { createMesh, edgeKey } from '../src/mesh.js';
import { buildEdgeMap, EDGE_NON_MANIFOLD, EDGE_MANIFOLD, EDGE_BOUNDARY } from '../src/edges.js';
import { analyzeSmoothing, applyCornerNormalMode, NORMAL_EQUAL, NORMAL_WEIGHTED } from '../src/smoothing.js';
import { creaseWall, touchPanels, tripod } from '../src/samples.js';

test('三面共边被标记为非流形并一律断开，与阈值无关', () => {
  const { mesh } = tripod();
  const edgeMap = buildEdgeMap(mesh);
  assert.equal(edgeMap.get(edgeKey(0, 1)).topology, EDGE_NON_MANIFOLD);
  for (const threshold of [0, 30, 180]) {
    const analysis = analyzeSmoothing(mesh, { thresholdDeg: threshold });
    const record = analysis.edgeByKey.get(edgeKey(0, 1));
    assert.equal(record.status, 'break-non-manifold');
    // 每个面的每个角点各自成扇区，共 9 个
    assert.equal(analysis.stats.sectorCount, 9);
  }
});

test('硬边始终断开，即使夹角为 0', () => {
  const mesh = createMesh(
    [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0]],
    [[0, 1, 2], [0, 2, 3]],
    { hardEdges: [[0, 2]] },
  );
  const analysis = analyzeSmoothing(mesh, { thresholdDeg: 180 });
  assert.equal(analysis.edgeByKey.get(edgeKey(0, 2)).status, 'break-hard');
  assert.equal(analysis.edgeByKey.get(edgeKey(0, 2)).hard, true);
  // 硬边两端的顶点各有两个扇区
  const atV0 = analysis.sectors.filter((s) => s.vertex === 0);
  assert.equal(atV0.length, 2);
});

test('阈值只允许合法共享边跨过：边界与非流形边不受阈值影响', () => {
  const { mesh } = creaseWall();
  const edgeMap = buildEdgeMap(mesh);
  const boundary = [...edgeMap.values()].filter((e) => e.topology === EDGE_BOUNDARY);
  assert.ok(boundary.length >= 4);
  const analysis = analyzeSmoothing(mesh, { thresholdDeg: 180 });
  for (const e of boundary) {
    assert.equal(analysis.edgeByKey.get(e.key).status, 'boundary');
  }
});

test('25° 斜切在阈值 30 时平滑、阈值 20 时断开；90° 端盖始终断开', () => {
  const loose = analyzeSmoothing(creaseWall().mesh, { thresholdDeg: 30 });
  assert.equal(loose.edgeByKey.get(edgeKey(2, 3)).status, 'smooth');
  assert.equal(loose.edgeByKey.get(edgeKey(0, 2)).status, 'break-angle');

  const tight = analyzeSmoothing(creaseWall().mesh, { thresholdDeg: 20 });
  assert.equal(tight.edgeByKey.get(edgeKey(2, 3)).status, 'break-angle');
  assert.equal(tight.edgeByKey.get(edgeKey(0, 2)).status, 'break-angle');
});

test('只在一个顶点接触的两个零件不互相拉偏（阈值 180 仍分扇区）', () => {
  const { mesh, touchVertex } = touchPanels();
  const analysis = analyzeSmoothing(mesh, { thresholdDeg: 180 });
  const atTouch = analysis.sectors.filter((s) => s.vertex === touchVertex);
  assert.equal(atTouch.length, 2);
  // 每个扇区只包含本零件的两个面，绝不混入另一零件的面
  const memberSets = atTouch.map((s) => new Set(s.faceIndices));
  assert.equal(memberSets[0].size, 2);
  assert.equal(memberSets[1].size, 2);
  for (const faceIndex of memberSets[0]) assert.ok(!memberSets[1].has(faceIndex));
  // 两个扇区都只有两个面、法线相同但身份独立（不同 sectorId）
  assert.notEqual(atTouch[0].id, atTouch[1].id);
});

test('同一顶点不同平滑扇区拥有不同法线', () => {
  const { mesh } = creaseWall();
  const analysis = analyzeSmoothing(mesh, { thresholdDeg: 30 });
  const atV0 = analysis.sectors.filter((s) => s.vertex === 0);
  assert.equal(atV0.length, 2);
  assert.ok(Math.abs(angle(atV0[0].areaWeightedNormal, atV0[1].areaWeightedNormal) - 90) < 1e-9);
});

function angle(a, b) {
  const d = Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2]));
  return (Math.acos(d) * 180) / Math.PI;
}

test('面积悬殊扇区同时给出加权与等权法线，且两者方向不同', () => {
  const { mesh } = creaseWall();
  const analysis = analyzeSmoothing(mesh, { thresholdDeg: 30 });
  const flagged = analysis.sectors.filter((s) => s.disparity);
  assert.ok(flagged.length >= 1);
  for (const sector of flagged) {
    assert.ok(sector.areaRatio >= 4);
    const divergence = angle(sector.areaWeightedNormal, sector.equalWeightNormal);
    assert.ok(divergence > 1);
  }
});

test('切换法线模式不改变扇区划分，只改角点取值', () => {
  const { mesh } = creaseWall();
  const analysis = analyzeSmoothing(mesh, { thresholdDeg: 30 });
  // 选取一个面积悬殊扇区的角点，加权与等权方向应当不同。
  const disparitySector = analysis.sectors.find((s) => s.disparity);
  const targetFace = mesh.faces[disparitySector.faceIndices[0]];
  const slot = targetFace.indices.indexOf(disparitySector.vertex);

  applyCornerNormalMode(mesh, analysis, NORMAL_WEIGHTED);
  const weighted = targetFace.corners[slot].normal.slice();
  applyCornerNormalMode(mesh, analysis, NORMAL_EQUAL);
  const equal = targetFace.corners[slot].normal.slice();
  assert.deepEqual(equal, disparitySector.equalWeightNormal);
  assert.notDeepEqual(weighted, equal);
  assert.deepEqual(weighted, disparitySector.areaWeightedNormal);
  // 扇区身份不受模式切换影响
  assert.equal(targetFace.corners[slot].sectorId, disparitySector.id);
  applyCornerNormalMode(mesh, analysis, NORMAL_WEIGHTED);
  assert.deepEqual(targetFace.corners[slot].normal, weighted);
});

test('退化面不参与邻接，角点法线记空', () => {
  const { mesh } = creaseWall();
  const analysis = analyzeSmoothing(mesh, { thresholdDeg: 30 });
  const degenerate = mesh.faces.find((f) => f.kind === 'degenerate');
  assert.ok(degenerate.corners.every((c) => c.normal === null && c.sectorId === null));
  for (const edge of analysis.edges) {
    assert.ok(!edge.faces.includes(degenerate.faceIndex));
  }
});

test('阈值越界被拒绝', () => {
  assert.throws(() => analyzeSmoothing(creaseWall().mesh, { thresholdDeg: -1 }), RangeError);
  assert.throws(() => analyzeSmoothing(creaseWall().mesh, { thresholdDeg: 181 }), RangeError);
});

test('流形/边界拓扑分类正确', () => {
  const mesh = createMesh(
    [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0]],
    [[0, 1, 2], [0, 2, 3]],
  );
  const edgeMap = buildEdgeMap(mesh);
  assert.equal(edgeMap.get(edgeKey(0, 2)).topology, EDGE_MANIFOLD);
  assert.equal(edgeMap.get(edgeKey(0, 1)).topology, EDGE_BOUNDARY);
});
