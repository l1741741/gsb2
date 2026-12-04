import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSampleFile } from '../dist/sample.js';
import { analyzeFile } from '../dist/issues.js';

const file = buildSampleFile();
const analysis = analyzeFile(file);

test('样例体检覆盖转弯/自交/相接/稀疏/数据特征', () => {
  const kinds = new Set(analysis.markers.map((m) => m.kind));
  for (const kind of ['corner', 'sparse', 'cross', 'junction', 'data']) {
    assert.ok(kinds.has(kind), `缺少标记类型 ${kind}；实际 ${[...kinds].join(',')}`);
  }
  const s = analysis.stats;
  assert.ok(s.selfCrossings >= 2, `自交检测数 ${s.selfCrossings}`);
  assert.ok(s.junctions >= 1, `相接数 ${s.junctions}`);
  assert.ok(s.sparseSegments >= 3, `稀疏段数 ${s.sparseSegments}`);
  assert.ok(s.sharpTurns >= 2, `转弯标记数 ${s.sharpTurns}`);
  assert.ok(s.duplicatePoints >= 2, `重复点 ${s.duplicatePoints}`);
  assert.ok(s.zeroPressurePoints >= 2, `零压点 ${s.zeroPressurePoints}`);
  assert.ok(s.longPauses >= 1, `长停顿 ${s.longPauses}`);
});

test('定位到设计的自交点 C-prime=(600,320) 与闭环点 C=(720,200)', () => {
  const crosses = analysis.markers.filter((m) => m.kind === 'cross');
  const near = (x, y, tol = 12) => crosses.some((m) => Math.hypot(m.x - x, m.y - y) < tol);
  assert.ok(near(600, 320), `未找到 (600,320) 附近自交：${crosses.map((m) => `(${m.x.toFixed(0)},${m.y.toFixed(0)})`).join(' ')}`);
  assert.ok(near(720, 200), '未找到 (720,200) 闭环/入笔交点');
});

test('定位到两笔相接点 E=(380,490)', () => {
  const junctions = analysis.markers.filter((m) => m.kind === 'junction');
  assert.ok(junctions.length >= 1);
  assert.ok(junctions.some((m) => Math.hypot(m.x - 380, m.y - 490) < 6),
    `相接点位置异常：${junctions.map((m) => `(${m.x.toFixed(0)},${m.y.toFixed(0)})`).join(' ')}`);
  const j = junctions.find((m) => Math.hypot(m.x - 380, m.y - 490) < 6);
  assert.deepEqual(j.strokeIds.sort(), ['junction-base', 'junction-top'].sort());
  // 相接标记的时间定位到第二笔起笔时刻 4880
  assert.ok(Math.abs(j.t - 4880) < 50, `junction t=${j.t}`);
});

test('标记按时间排序，且坐标为文档像素', () => {
  const ts = analysis.markers.map((m) => m.t);
  for (let i = 1; i < ts.length; i++) assert.ok(ts[i] >= ts[i - 1] - 1);
  for (const m of analysis.markers) {
    assert.ok(m.x >= 0 && m.x <= file.canvas.width);
    assert.ok(m.y >= 0 && m.y <= file.canvas.height);
  }
});

test('体检是纯函数：重复分析结果一致', () => {
  const again = analyzeFile(buildSampleFile());
  assert.equal(again.markers.length, analysis.markers.length);
  assert.deepEqual(again.stats, analysis.stats);
});
