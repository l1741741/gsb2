// @ts-nocheck
/**
 * UI 冒烟测试：用 jsdom 加载 web/index.html 的结构，把 Canvas 2D 替换为记录 mock，
 * 然后导入「构建后」的 web/dist/ui/main.js（真实交付物），模拟作者的主要操作动线：
 * 首屏示例 → 问题列表定位（HUD 时间对齐）→ 单步音符 → 改阈值 → 阈值用例核对 →
 * 轨道切换 → 核对表渲染 → 手动泵帧触发 Canvas 绘制。
 *
 * jsdom 是可选 devDependency；未安装时本测试自动 skip，不影响 `npm test`。
 * 运行：npm run test:ui（会先执行 web 构建）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const htmlPath = resolve(here, '..', 'web', 'index.html');
const builtEntry = resolve(here, '..', 'web', 'dist', 'ui', 'main.js');

test('构建后的浏览器应用在 jsdom 中完成主要检查动线', async (t) => {
  let JSDOM;
  try {
    ({ JSDOM } = await import('jsdom'));
  } catch {
    t.skip('未安装 jsdom（npm i -D jsdom），跳过 UI 冒烟');
    return;
  }

  const html = await readFile(htmlPath, 'utf8');
  const dom = new JSDOM(html, { url: 'http://localhost:4188/web/', pretendToBeVisual: true });
  const { window } = dom;

  // --- Canvas 2D mock：任何方法都安全 no-op，measureText 返回固定宽度 ---
  const ctxMock = new Proxy({}, {
    get(target, prop) {
      if (prop === 'measureText') return (text) => ({ width: String(text).length * 7 });
      if (prop in target) return target[prop];
      return typeof prop === 'string' ? () => {} : undefined;
    },
    set(target, prop, value) {
      target[prop] = value;
      return true;
    },
  });
  window.HTMLCanvasElement.prototype.getContext = function getContext() {
    return ctxMock;
  };

  // --- rAF 手动泵帧，避免 jsdom 不驱动动画 ---
  let rafCallback = null;
  window.requestAnimationFrame = (cb) => {
    rafCallback = cb;
    return 1;
  };
  window.cancelAnimationFrame = () => {};

  // 安装全局环境后导入构建产物（main.js 导入即 mountApp）
  globalThis.window = window;
  globalThis.document = window.document;
  await import(builtEntry);

  const doc = window.document;
  const $ = (id) => doc.getElementById(id);
  const pump = (count = 2, start = performance.now()) => {
    for (let i = 1; i <= count; i += 1) {
      if (typeof rafCallback === 'function') rafCallback(start + i * 16);
    }
  };
  pump(3);

  // 1) 首屏：示例谱面 → 4 条问题、17 个音符、4 组齐奏、18 行测试表
  assert.equal($('issue-count').textContent, '4');
  assert.equal(doc.querySelectorAll('.issue-card').length, 4);
  assert.equal(doc.querySelectorAll('.note-row').length, 17);
  assert.equal(doc.querySelectorAll('.unison-card').length, 4);
  assert.equal(doc.querySelectorAll('#check-table tbody tr').length, 18);
  assert.equal(doc.querySelectorAll('.threshold-case').length, 3);
  assert.match($('chart-subtitle').textContent, /示例谱面/);
  assert.equal($('hud-time-ms').textContent, '0 ms');

  // 2) 点击第一条问题（按时间排序应为 C 轨 n10/n11 间隔，锚点 480ms）→ HUD 定位到 480ms，选中 n10 且对齐
  const firstCard = doc.querySelector('.issue-card');
  assert.ok(firstCard);
  const firstIssueId = firstCard?.dataset.issueId;
  assert.equal(firstIssueId, 'judge-gap:lane-C:n10|n11');
  firstCard.click();
  pump(1);
  const selectedCard = doc.querySelector('.issue-card.selected');
  assert.ok(selectedCard, '点击后应出现带 selected 的问题卡片（列表已重渲染，需重新查询）');
  assert.equal(selectedCard?.dataset.issueId, firstIssueId);
  assert.equal($('hud-time-ms').textContent, '480 ms');
  assert.ok($('drag-live').textContent.includes('n10'));
  assert.ok($('drag-live').textContent.includes('已对齐'));

  // 3) 单步下一个音符：n10 → n11（540ms），再上一步回到 n10（480ms）
  $('btn-next').click();
  assert.equal($('hud-time-ms').textContent, '540 ms');
  assert.ok($('drag-live').textContent.includes('n11'));
  $('btn-prev').click();
  assert.equal($('hud-time-ms').textContent, '480 ms');

  // 4) 阈值改为 60ms：两条间隔问题消失，只剩 2 条结构问题；报告阈值输入同步
  const thresholdNumber = $('threshold-number');
  thresholdNumber.value = '60';
  thresholdNumber.dispatchEvent(new window.Event('input', { bubbles: true }));
  pump(1);
  assert.equal($('issue-count').textContent, '2');
  assert.equal(doc.querySelectorAll('.issue-card').length, 2);
  assert.equal(thresholdNumber.value, '60');

  // 5) 阈值用例按钮：切到 75ms 并核对预期 3 条且界面给出 ✓
  const case75 = [...doc.querySelectorAll('.threshold-case')].find((el) => el.textContent.includes('75 ms'));
  assert.ok(case75);
  case75.click();
  assert.equal($('issue-count').textContent, '3');
  const resultsText = [...doc.querySelectorAll('.tc-result')].map((el) => el.textContent).join(' | ');
  assert.match(resultsText, /与预期一致/);

  // 6) 轨道切换：隐藏 A 轨后 chip 进入 is-hidden，音符列表不再含 A 轨行（首行应为 B 轨 n02? 列表按时间排序）
  const firstChip = doc.querySelector('.track-chip');
  assert.ok(firstChip);
  firstChip.click();
  pump(1);
  const chipsAfterHide = [...doc.querySelectorAll('.track-chip')];
  assert.ok(chipsAfterHide[0]?.classList.contains('is-hidden'));
  assert.equal(chipsAfterHide[0]?.getAttribute('aria-pressed'), 'false');
  const noteRows = [...doc.querySelectorAll('.note-row')];
  const noteIds = noteRows.map((row) => row.querySelector('.mono-id')?.textContent);
  assert.ok(!noteIds.includes('n01')); // n01 是 A 轨
  assert.ok(noteIds.includes('n02')); // n02 是 B 轨
  chipsAfterHide[0]?.click(); // 恢复（列表已重渲染，用新节点）
  pump(1);
  assert.equal(doc.querySelectorAll('.note-row').length, 17);

  // 7) 播放/暂停按钮切换标签（走带等价性已由 transport 单测覆盖，这里只验证接线）
  const playBtn = $('btn-play');
  playBtn.click();
  assert.equal(playBtn.textContent, '⏸');
  pump(5, performance.now());
  playBtn.click();
  assert.equal(playBtn.textContent, '▶');

  // 8) 核对表「运行整张测试表核对」按钮不报错并给出一致 toast
  const selfCheck = [...doc.querySelectorAll('#check-table button')].find((b) => b.textContent.includes('运行整张测试表'));
  assert.ok(selfCheck);
  selfCheck.click();
  await new Promise((resolve) => setTimeout(resolve, 50));
  const toast = doc.getElementById('app-toast');
  assert.ok(toast?.textContent.includes('全部一致'));

  // 9) 导出按钮在 jsdom 下若不支持下载会走 toast 提示，不应抛异常
  $('btn-export-md').click();
  await new Promise((resolve) => setTimeout(resolve, 50));

  dom.window.close();
});
