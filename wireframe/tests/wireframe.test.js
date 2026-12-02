import test from 'node:test';
import assert from 'node:assert/strict';
import { runSelfChecks } from '../src/selftest.js';

// 浏览器面板与命令行共用同一套自检断言。
test('内置自检套件全部通过（局部遮挡/共面边/一致性/SVG/解析器/精确拆分）', () => {
  const report = runSelfChecks();
  for (const r of report.results) {
    assert.ok(r.ok, `[${r.id}] ${r.name}\n  ${r.detail}`);
  }
  assert.equal(report.ok, true);
  assert.ok(report.total >= 10, `自检用例数异常：${report.total}`);
});
