import test from 'node:test';
import assert from 'node:assert/strict';
import { runScaleChecks } from '../src/verify-properties.js';

// 需求 5：程序生成文本样块、照片色块、重叠保护区，在多个缩放级别验证结果。
for (const scale of [1, 2, 3]) {
  test(`多缩放级别示例验证 scale=${scale} (${1000 * scale}x${1400 * scale})`, () => {
    const report = runScaleChecks(scale);
    for (const check of report.checks) {
      assert.ok(check.ok, `[scale=${scale}] ${check.name} 失败：${check.error ?? ''}`);
    }
    assert.equal(report.ok, true);
    // 关键可读性指标在所有缩放级别都应达标
    assert.ok(report.metrics.paleNote.outputContrast >= 4.5,
      `淡色小字输出对比度 ${report.metrics.paleNote?.outputContrast}`);
    assert.ok(report.metrics.paleTableRow.outputContrast >= 4.5,
      `灰阶表格输出对比度 ${report.metrics.paleTableRow?.outputContrast}`);
  });
}

test('三个缩放级别的可读性指标保持一致量级', () => {
  const summaries = [1, 2, 3].map((scale) => runScaleChecks(scale));
  for (const report of summaries) assert.equal(report.ok, true);
  const noteCR = summaries.map((r) => r.metrics.paleNote.outputContrast);
  const tableCR = summaries.map((r) => r.metrics.paleTableRow.outputContrast);
  // 放大后笔画/羽化同步放大，对比度不应坍塌
  assert.ok(Math.min(...noteCR) >= 6, `淡色小字对比度跨缩放异常: ${noteCR.join(',')}`);
  assert.ok(Math.min(...tableCR) >= 6, `表格灰字对比度跨缩放异常: ${tableCR.join(',')}`);
});
