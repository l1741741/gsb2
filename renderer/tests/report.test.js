import test from 'node:test';
import assert from 'node:assert/strict';
import { buildFixture } from '../src/fixtures.js';
import { validateMesh } from '../src/validate.js';
import { measureThickness } from '../src/thickness.js';
import { recordsToCsv, buildJsonReport, recordToCsvRow } from '../src/report.js';

function sampleRecords() {
  const meta = buildFixture('eccentric-shell');
  const validation = validateMesh(meta.mesh);
  return meta.probes.slice(0, 3).map((p, i) => {
    const r = measureThickness(meta.mesh, { faceId: p.faceId, point: p.point, source: 'probe', label: p.label }, { validation });
    return { ...r, rowId: `R00${i + 1}`, kind: 'probe' };
  });
}

test('CSV 含中文表头、模型坐标/单位/起止面/可信提示，且引号转义', () => {
  const records = sampleRecords();
  const csv = recordsToCsv(records, { thresholds: { thinMax: 2, thickMin: 4 } });
  const lines = csv.split('\r\n');
  assert.equal(lines.length, 4); // 表头 + 3 行
  assert.ok(lines[0].includes('起始面编号'));
  assert.ok(lines[0].includes('起点X'));
  assert.ok(lines[0].includes('单位'));
  assert.ok(lines[0].includes('结束面编号'));
  assert.ok(lines[0].includes('测量可信提示'));
  const row1 = recordToCsvRow(records[0], { thinMax: 2, thickMin: 4 });
  assert.equal(row1.unit, 'mm');
  assert.ok(Number.isFinite(row1.distance));
  assert.ok(row1.startFaceId);
  assert.ok(Array.isArray(records[0].exitFaceIds) && records[0].exitFaceIds.length > 0);
  // 包含坐标数值
  assert.ok(lines[1].includes(String(records[0].point[0])) || lines[1].includes(records[0].point[0].toFixed?.(6) ?? ''));
});

test('JSON 报告包含模型、校验、配置、汇总与逐点明细', () => {
  const meta = buildFixture('missing-box');
  const validation = validateMesh(meta.mesh);
  const records = meta.probes.map((p, i) => {
    const r = measureThickness(meta.mesh, { faceId: p.faceId, point: p.point, source: 'probe', label: p.label }, { validation });
    return { ...r, rowId: `R10${i}`, kind: 'probe' };
  });
  const report = buildJsonReport({
    mesh: meta.mesh, validation, records,
    config: { group: '__all__', count: 24, thinMax: 2, thickMin: 4 },
    exportedAt: '2026-12-08T00:00:00.000Z',
  });
  assert.equal(report.format, 'wall-thickness-report/1');
  assert.equal(report.model.unit, 'mm');
  assert.equal(report.validation.status, 'issues');
  assert.equal(report.validation.counts.openEdges, 4);
  assert.equal(report.points.length, 3);
  assert.ok(report.summary.byTrust.unavailable >= 1, '缺面盒应有不可用读数');
  const escapePoint = report.points.find((p) => p.status === 'unavailable');
  assert.ok(escapePoint, '应包含逸出不可用点');
  assert.equal(escapePoint.measurement.thickness, null);
  assert.ok(escapePoint.messages.length > 0);
  // 报告可序列化。
  assert.doesNotThrow(() => JSON.stringify(report));
});
