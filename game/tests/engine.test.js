import test from 'node:test';
import assert from 'node:assert/strict';
import { ruleChecks } from './rule-checks.js';

// 同一批规则检查在浏览器 tests.html 中也会运行。
for (const check of ruleChecks) {
  test(check.name, () => check.run(assert));
}
