import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSampleChart } from '../src/sample.ts';
import { validateChart } from '../src/validate.ts';
import { createTimeline } from '../src/timeline.ts';
import { checkChart } from '../src/rules.ts';
import { buildReport, renderJsonReport, renderMarkdown, reportFileName } from '../src/report.ts';

function reportAt(thresholdMs: number) {
  const chart = validateChart(buildSampleChart());
  const timeline = createTimeline(chart);
  const result = checkChart(chart, timeline, thresholdMs);
  return { chart, timeline, result, report: buildReport(chart, timeline, result, { exportedAt: '2026-12-05T00:00:00.000Z' }) };
}

test('Markdown 报告包含当前阈值、实际差值、全部问题编号与齐奏编号', () => {
  const { report } = reportAt(80);
  const md = renderMarkdown(report);
  assert.match(md, /阈值：\*\*相邻判定间隔 < 80 ms/);
  assert.match(md, /judge-gap|间隔过近/);
  assert.ok(md.includes('n05') && md.includes('n06') && md.includes('n07'));
  assert.ok(md.includes('n10') && md.includes('n11') && md.includes('60'));
  assert.ok(md.includes('n13') && md.includes('n14') && md.includes('75'));
  // 合法齐奏节列出全部组及编号（成员按轨道顺序排列，这里逐个编号核对）
  assert.ok(md.includes('合法齐奏'));
  assert.ok(md.includes('n01、n02'));
  assert.ok(md.includes('n05、n10'));
  for (const id of ['n03', 'n04', 'n09']) assert.ok(md.includes(id), `齐奏 U2 应包含 ${id}`);
  assert.ok(md.includes('n12、n16'));
  // 齐奏行里编号与轨道名配对可见
  assert.ok(md.includes('n09@轨道 B'));
  assert.ok(md.includes('n03@轨道 C'));
  assert.ok(md.includes('n04@轨道 D'));
  // 边界约定与停拍侧别
  assert.ok(md.includes('停拍入口侧'));
  assert.ok(md.includes('Δ === 阈值'));
});

test('导出报告与当前阈值对应：改阈值后报告内容随之变化', () => {
  const r80 = reportAt(80);
  const r60 = reportAt(60);
  const md80 = renderMarkdown(r80.report);
  const md60 = renderMarkdown(r60.report);
  assert.equal(r80.report.thresholdMs, 80);
  assert.equal(r60.report.thresholdMs, 60);
  assert.match(md80, /< 80 ms/);
  assert.match(md60, /< 60 ms/);
  // 60 阈值下两条间隔问题消失，但结构问题仍在
  assert.ok(md80.includes('n13') && md80.includes('n14'));
  assert.ok(!md60.includes('n13 与 n14'));
  assert.ok(md60.includes('n05') && md60.includes('n06'));
  assert.ok(md60.includes('n06') && md60.includes('n07'));
  // JSON 报告同样携带阈值与结构化问题
  const json = JSON.parse(renderJsonReport(r60.report)) as ReturnType<typeof buildReport>;
  assert.equal(json.thresholdMs, 60);
  assert.equal(json.summary.issueCount, 2);
  assert.ok(json.issues.every((issue) => issue.kind !== 'judge-gap'));
  assert.equal(json.boundaryConventions.length, 7);
});

test('报告文件名携带阈值且去除不安全字符', () => {
  assert.equal(reportFileName('示例谱面 · x/y', 80, 'md'), 'chart-report-示例谱面-x-y-gap80ms.md');
  assert.match(reportFileName('a b/c', 120, 'json'), /^chart-report-a-b-c-gap120ms\.json$/);
});
