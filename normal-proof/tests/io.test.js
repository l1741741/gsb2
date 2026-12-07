import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeSmoothing } from '../src/smoothing.js';
import { creaseWall, tripod } from '../src/samples.js';
import { exportJSON, importJSON, exportOBJ, EXPORT_FORMAT, EXPORT_VERSION } from '../src/io.js';
import { edgeKey } from '../src/mesh.js';
import { approxEqual } from '../src/vec3.js';
import { edgeSideComparison, faceVectorInspection, buildReport } from '../src/report.js';
import { lambert } from '../src/lighting.js';

test('JSON 导出/读入为完整往返：顺序、材质、扇区法线一致', () => {
  const { mesh } = creaseWall();
  const analysis = analyzeSmoothing(mesh, { thresholdDeg: 30 });
  const data = exportJSON(mesh, analysis);
  assert.equal(data.format, EXPORT_FORMAT);
  assert.equal(data.version, EXPORT_VERSION);

  const { mesh: reloaded, warnings } = importJSON(JSON.parse(JSON.stringify(data)));
  assert.equal(warnings.length, 0);
  assert.deepEqual(reloaded.positions, mesh.positions);
  assert.deepEqual(reloaded.faces.map((f) => f.indices), mesh.faces.map((f) => f.indices));
  assert.deepEqual(reloaded.faces.map((f) => f.material), mesh.faces.map((f) => f.material));
  reloaded.faces.forEach((face, fi) => {
    face.corners.forEach((corner, slot) => {
      if (corner.normal === null) {
        assert.equal(mesh.faces[fi].corners[slot].normal, null);
      } else {
        assert.ok(approxEqual(corner.normal, mesh.faces[fi].corners[slot].normal, 1e-8));
      }
    });
  });
});

test('退化面在导出中保留且法线为空，重新读入强制校验空法线', () => {
  const { mesh } = creaseWall();
  const analysis = analyzeSmoothing(mesh, { thresholdDeg: 30 });
  const data = exportJSON(mesh, analysis);
  const storedDegenerate = data.faces.find((f) => f.kind === 'degenerate');
  assert.equal(storedDegenerate.faceNormal, null);
  assert.ok(storedDegenerate.corners.every((c) => c.normal === null));

  const tampered = JSON.parse(JSON.stringify(data));
  tampered.faces.find((f) => f.kind === 'degenerate').faceNormal = [1, 0, 0];
  assert.throws(() => importJSON(tampered), /法线必须为空/);
});

test('OBJ 导出保留材质分组，退化面不挂 vn', () => {
  const { mesh } = creaseWall();
  analyzeSmoothing(mesh, { thresholdDeg: 30 });
  const obj = exportOBJ(mesh);
  assert.match(obj, /usemtl wall-front/);
  assert.match(obj, /usemtl wall-chamfer/);
  assert.match(obj, /usemtl wall-endcap/);
  const faceLines = obj.split('\n').filter((l) => l.startsWith('f '));
  const degenerateLine = faceLines.find((l) => !l.includes('//'));
  assert.ok(degenerateLine);
  assert.equal(faceLines.length, mesh.faces.length);
});

test('硬边登记随导出往返，并在边两侧产生不同法线与亮度', () => {
  const built = creaseWall();
  built.mesh.hardEdges.add(edgeKey(...built.suggestedHardEdge));
  const analysis = analyzeSmoothing(built.mesh, { thresholdDeg: 30 });
  const data = exportJSON(built.mesh, analysis);
  assert.deepEqual(data.hardEdges, [[2, 3]]);

  const { mesh: reloaded } = importJSON(JSON.parse(JSON.stringify(data)));
  assert.ok(reloaded.hardEdges.has(edgeKey(2, 3)));
  const reAnalysis = analyzeSmoothing(reloaded, { thresholdDeg: 30 });
  assert.equal(reAnalysis.edgeByKey.get(edgeKey(2, 3)).status, 'break-hard');

  const light = [-0.4, 0.7, 0.6];
  const cmp = edgeSideComparison(reloaded, reAnalysis, edgeKey(2, 3), light);
  assert.equal(cmp.sideA.corners.length, 2);
  assert.equal(cmp.sideB.corners.length, 2);
  const nA = cmp.sideA.corners[0].normal;
  const nB = cmp.sideB.corners[0].normal;
  assert.ok(!approxEqual(nA, nB, 1e-6));
  // 亮度与 lambert 模型一致
  assert.ok(Math.abs(cmp.sideA.corners[0].brightness - lambert(nA, light)) < 1e-12);
});

test('点选面返回面法线与三个角点法线；退化面返回无方向说明', () => {
  const { mesh } = creaseWall();
  const analysis = analyzeSmoothing(mesh, { thresholdDeg: 30 });
  const info = faceVectorInspection(mesh, analysis, 0, [-0.4, 0.7, 0.6]);
  assert.equal(info.corners.length, 3);
  assert.ok(info.corners.every((c) => Array.isArray(c.normal) && c.normal.length === 3));
  assert.ok(info.faceBrightness > 0 && info.faceBrightness <= 1);

  const degenerateIndex = mesh.faces.findIndex((f) => f.kind === 'degenerate');
  const degInfo = faceVectorInspection(mesh, analysis, degenerateIndex, [-0.4, 0.7, 0.6]);
  assert.equal(degInfo.degenerate, true);
  assert.match(degInfo.message, /无方向/);
});

test('报告包含退化面原编号与非流形边记录', () => {
  const { mesh } = tripod();
  const analysis = analyzeSmoothing(mesh, { thresholdDeg: 30 });
  const report = buildReport(mesh, analysis);
  assert.equal(report.nonManifoldEdges.length, 1);
  assert.deepEqual(report.nonManifoldEdges[0].edge, [0, 1]);

  const wallBuilt = creaseWall();
  const wall = analyzeSmoothing(wallBuilt.mesh, { thresholdDeg: 30 });
  const wallReport = buildReport(wallBuilt.mesh, wall);
  assert.deepEqual(wallReport.degenerateFaces.map((d) => d.originalIndex), [6]);
});
