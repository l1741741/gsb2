// 浏览器内规则测试运行器：与 Node 的 engine.test.js 共用 rule-checks.js。
// 打开 game/tests.html 即可离线运行全部规则断言（耗尽 / 重连 / 孤立环路 / 依赖顺序等）。

import { ruleChecks } from './rule-checks.js';

class BrowserAssert {
  ok(value, message = 'expected truthy') {
    if (!value) throw new Error(message);
  }

  equal(actual, expected, message = '') {
    if (!Object.is(actual, expected)) {
      throw new Error(`${message || 'equal'}: 实际 ${JSON.stringify(actual)} !== 期望 ${JSON.stringify(expected)}`);
    }
  }

  deepEqual(actual, expected, message = '') {
    const a = JSON.stringify(actual);
    const b = JSON.stringify(expected);
    if (a !== b) throw new Error(`${message || 'deepEqual'}:\n  实际 ${a}\n  期望 ${b}`);
  }

  throws(fn, pattern, message = '') {
    try {
      fn();
    } catch (error) {
      if (pattern && !pattern.test(error.message)) {
        throw new Error(`${message || 'throws'}: 错误信息 /${pattern}/ 不匹配：${error.message}`);
      }
      return;
    }
    throw new Error(message || 'expected function to throw');
  }
}

const resultsEl = document.querySelector('#results');
const summaryEl = document.querySelector('#summary');
const assert = new BrowserAssert();
const results = [];

for (const check of ruleChecks) {
  const item = document.createElement('div');
  item.className = 'test-item';
  const name = document.createElement('div');
  name.className = 't-name';
  name.textContent = check.name;
  const badge = document.createElement('span');
  badge.className = 't-result';
  item.append(badge, name);
  try {
    check.run(assert);
    results.push({ name: check.name, ok: true });
    item.classList.add('pass');
    badge.textContent = 'PASS';
    badge.style.color = 'var(--green)';
  } catch (error) {
    results.push({ name: check.name, ok: false, error: error.message });
    item.classList.add('fail');
    badge.textContent = 'FAIL';
    badge.style.color = 'var(--red)';
    const detail = document.createElement('div');
    detail.className = 't-detail';
    detail.textContent = error.message;
    item.appendChild(detail);
  }
  resultsEl.appendChild(item);
}

const passed = results.filter((r) => r.ok).length;
const failed = results.length - passed;
summaryEl.textContent = `${passed}/${results.length} 项规则检查通过${failed ? `，${failed} 项失败` : ' ✓'}`;
summaryEl.className = `test-summary ${failed ? 'fail' : 'pass'}`;

window.__ruleTestResults = results;
window.__ruleTestDone = true;
