import test from 'node:test';
import assert from 'node:assert/strict';
import { runSelfCheck, selfCheckSummary } from '../src/core/selfcheck.js';

test('内置样例的全部自检断言通过（已知面积/边界、拓扑、20 场景换视角、选区往返）', () => {
  const results = runSelfCheck();
  const summary = selfCheckSummary(results);
  if (!summary.allPassed) {
    const failures = results.filter((r) => !r.ok)
      .map((r) => `  [${r.group}] ${r.name}\n    ${r.detail}`)
      .join('\n');
    console.error(`自检失败 ${summary.failed} 项:\n${failures}`);
  }
  assert.equal(summary.failed, 0);
  assert.ok(summary.passed >= 120, `断言数应充足，实际 ${summary.passed}`);
});
