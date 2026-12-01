import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { normalizeDataset, validateDataset } from '../src/dataset.js';
import { analyze, THRESHOLDS } from '../src/analysis.js';
import { recommendStyles } from '../src/styles.js';
import { buildConflictReport, buildMarkdown } from '../src/report.js';

const here = dirname(fileURLToPath(import.meta.url));
const dataDir = join(here, '..', 'data');

function loadSample(file) {
  const raw = JSON.parse(readFileSync(join(dataDir, file), 'utf8'));
  const check = validateDataset(raw);
  assert.ok(check.ok, `${file} 校验通过: ${check.errors.join('; ')}`);
  return normalizeDataset(raw);
}

function authoredStyles(ds) {
  return Object.fromEntries(ds.routes.map((r) => [r.id, r.style?.combo ?? null]));
}

function findingKinds(report, status = null) {
  return report.findings.filter((f) => (status ? f.status === status : true)).map((f) => f.kind);
}

test('三个本地样例均通过结构校验', () => {
  for (const f of ['four-seasons.json', 'shared-split.json', 'close-pair.json']) {
    loadSample(f);
  }
});

test('综合样例：识别 340 单位共享走廊、6 个交点簇、5 单位极近线与缩放阈值', () => {
  const ds = loadSample('four-seasons.json');
  const report = analyze(ds, { styles: authoredStyles(ds) });

  assert.equal(report.summary.corridors, 1);
  const cor = report.corridors[0];
  assert.ok(Math.abs(cor.length - 340) < 1);
  assert.deepEqual(cor.routeIds.sort(), ['autumn', 'summer']);
  assert.equal(report.summary.crossings, 6); // 含走廊两端汇合/分流；(590,430) 冗余顶点已滤除
  assert.equal(report.summary.closePairs, 1);
  assert.equal(report.closePairs[0].distance, 5);

  const zc = report.zoomChecks[0];
  const at1 = zc.levels.find((l) => l.zoom === 1);
  assert.ok(at1.gapPx < THRESHOLDS.zoomPxPass); // 全图尺度下 5 单位 ≈ 4.2px，不可靠
  assert.equal(zc.firstPassZoom, 2);
});

test('综合样例初始方案（夏/秋同组合、春/冬同组合）存在开放阻断', () => {
  const ds = loadSample('four-seasons.json');
  const report = analyze(ds, { styles: authoredStyles(ds) });
  const open = report.findings.filter((f) => f.status === 'open');
  assert.ok(open.some((f) => f.kind === 'corridor-same-style' && f.severity === 'major'));
  assert.ok(open.some((f) => f.kind === 'close-lines'));
  assert.ok(open.filter((f) => f.kind === 'cvd-collision').length >= 2);
  // 走廊有车道分离兜底，同组合定为 major；阻断来自聚焦样例中的交点同组合
  assert.equal(report.summary.blockers, 0);
  assert.ok(report.summary.majors >= 3);
});

test('应用推荐后：样式类阻断全部消除，但受保护色碰撞与极近几何保留为开放问题', () => {
  const ds = loadSample('four-seasons.json');
  const rec = recommendStyles(ds);
  assert.ok(rec, '样例允许组合足够分配');
  const combos = Object.values(rec);
  assert.equal(new Set(combos).size, combos.length, '推荐组合互不相同');

  const report = analyze(ds, { styles: rec });
  assert.equal(report.summary.blockers, 0);
  assert.equal(report.findings.filter((f) => f.kind === 'corridor-same-style').length, 0);
  assert.equal(report.findings.filter((f) => f.kind === 'crossing-same-style').length, 0);

  const openKinds = findingKinds(report, 'open');
  assert.ok(openKinds.includes('close-lines'));
  assert.ok(openKinds.includes('cvd-collision'));
  assert.ok(!openKinds.includes('corridor-same-style'));
  assert.ok(report.summary.open >= 3);

  // 推荐只产出 comboId，颜色数据原封不动
  assert.deepEqual(ds.routes.map((r) => r.color), ['#27a35b', '#d83a34', '#e8910c', '#2f6fd0']);
});

test('共享后分流样例：400 单位走廊 + 走廊中段三路线交点 + 分流点', () => {
  const ds = loadSample('shared-split.json');
  const authored = analyze(ds, { styles: authoredStyles(ds) });
  assert.equal(authored.summary.corridors, 1);
  assert.ok(Math.abs(authored.corridors[0].length - 400) < 1);
  assert.equal(authored.summary.crossings, 3); // 汇合点、中段丙线交点、分流点
  const mid = authored.crossings.find((c) => c.position === 'inside');
  assert.ok(mid, '走廊内部应有第三路线交点');
  assert.deepEqual(mid.routeIds.sort(), ['line-a', 'line-b', 'line-c']);

  // 初始甲/乙同为 dashed-square → 走廊样式冲突阻断
  assert.ok(authored.findings.some((f) => f.kind === 'corridor-same-style' && f.status === 'open'));

  const rec = recommendStyles(ds);
  const solved = analyze(ds, { styles: rec });
  assert.equal(solved.summary.blockers, 0);
  // 赤红/青蓝在灰度模拟下亮度接近 → 保留 CVD 开放问题
  assert.ok(solved.findings.some((f) => f.kind === 'cvd-collision' && f.status === 'open'));
});

test('极近双线样例：两个相隔 5 单位的交点不被去重合并', () => {
  const ds = loadSample('close-pair.json');
  const report = analyze(ds, { styles: authoredStyles(ds) });
  assert.equal(report.summary.closePairs, 1);
  assert.equal(report.summary.crossings, 2);
  const ys = report.crossings.map((c) => c.y).sort((a, b) => a - b);
  assert.ok(Math.abs(ys[0] - 300) < 0.1);
  assert.ok(Math.abs(ys[1] - 305) < 0.1);
  // 初始三条线同为 solid-circle → 两个交点都报相同样式阻断
  assert.equal(report.findings.filter((f) => f.kind === 'crossing-same-style').length, 2);

  const rec = recommendStyles(ds);
  const solved = analyze(ds, { styles: rec });
  assert.equal(solved.summary.blockers, 0);
  assert.ok(solved.findings.some((f) => f.kind === 'close-lines' && f.status === 'open'));
  assert.ok(solved.findings.filter((f) => f.kind === 'cvd-collision').length >= 2);
});

test('关闭车道分离会产生 corridor-no-lanes 阻断', () => {
  const ds = loadSample('shared-split.json');
  const report = analyze(ds, { styles: recommendStyles(ds), lanes: false });
  assert.ok(report.findings.some((f) => f.kind === 'corridor-no-lanes' && f.severity === 'blocker'));
});

test('不在允许清单内的组合报 style-not-allowed', () => {
  const ds = normalizeDataset({
    meta: { title: 'tiny', viewBox: [0, 0, 400, 300] },
    routes: [{
      id: 'r1', name: 'R1', color: '#ff0000',
      allowedCombos: ['solid-circle'],
      style: { combo: 'dotted-diamond' },
      geometry: [[0, 0], [100, 100]],
    }],
  });
  const report = analyze(ds, { styles: { r1: 'dotted-diamond' } });
  assert.ok(report.findings.some((f) => f.kind === 'style-not-allowed' && f.status === 'open'));
});

test('推荐在约束无解时返回 null（保留问题而非强行分配）', () => {
  const ds = normalizeDataset({
    meta: { title: 'infeasible', viewBox: [0, 0, 400, 300] },
    routes: [
      { id: 'a', name: 'A', color: '#ff0000', allowedCombos: ['solid-circle'], geometry: [[0, 0], [10, 10]] },
      { id: 'b', name: 'B', color: '#00ff00', allowedCombos: ['solid-circle'], geometry: [[0, 10], [10, 0]] },
    ],
  });
  assert.equal(recommendStyles(ds), null);
});

test('冲突报告 JSON 与 Markdown 包含完整审计信息', () => {
  const ds = loadSample('four-seasons.json');
  const state = { background: 'day', sim: 'normal', lanes: true, halos: true, styles: authoredStyles(ds) };
  const report = analyze(ds, state);
  const doc = buildConflictReport(ds, state, report, '2026-12-02T00:00:00.000Z');
  assert.equal(doc.schema, 'route-lab/conflicts@1');
  assert.equal(doc.findings.length, report.findings.length);
  assert.ok(doc.note.includes('不会被生成器自动修改'));

  const md = buildMarkdown(ds, state, report, '2026-12-02T00:00:00.000Z');
  assert.match(md, /# 路线冲突清单/);
  assert.match(md, /共享路段/);
  assert.match(md, /极近线与缩放可辨识性/);
  for (const f of report.findings) assert.ok(md.includes(f.id));
});
