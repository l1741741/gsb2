// UI 接线冒烟测试（手动运行：npm run smoke）。
// 用 jsdom 加载 index.html，桩掉 Canvas 2D 上下文 / ResizeObserver / rAF，
// 导入编译后的 dist/src/ui/main.js，模拟点击、键盘与参考解法回放。
// 这不是 npm test 的一部分（测试套件只跑引擎事件顺序测试）。
import { JSDOM } from 'jsdom';
import { readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const gameRoot = path.resolve(here, '..');
const html = await readFile(path.join(gameRoot, 'index.html'), 'utf8');

const dom = new JSDOM(html, { url: 'http://127.0.0.1:4180/', pretendToBeVisual: true });
const { window } = dom;

// --- 浏览器全局桩 -----------------------------------------------------------
globalThis.window = window;
globalThis.document = window.document;
globalThis.HTMLElement = window.HTMLElement;
globalThis.HTMLButtonElement = window.HTMLButtonElement;
globalThis.HTMLInputElement = window.HTMLInputElement;
globalThis.KeyboardEvent = window.KeyboardEvent;
globalThis.MouseEvent = window.MouseEvent;
// Node 22 自带只读 globalThis.navigator；UI 仅在点击复制时用到 clipboard，冒烟不触发。

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
globalThis.ResizeObserver = ResizeObserverStub;
window.ResizeObserver = ResizeObserverStub;

let rafCallback = null;
globalThis.requestAnimationFrame = (cb) => {
  rafCallback = cb;
  return 1;
};
globalThis.cancelAnimationFrame = () => {};
window.requestAnimationFrame = globalThis.requestAnimationFrame;

// Canvas 2D 上下文：全方法 no-op 的 Proxy（只验证调用路径不抛错）。
const noop = () => {};
const ctxStub = new Proxy(
  {},
  {
    get(_target, prop) {
      if (prop === 'createLinearGradient' || prop === 'createRadialGradient') {
        return () => ({ addColorStop: noop });
      }
      if (prop === 'canvas') return {};
      if (typeof prop === 'string') return noop;
      return undefined;
    },
    set() {
      return true;
    },
  },
);
window.HTMLCanvasElement.prototype.getContext = function getContext() {
  return ctxStub;
};

// --- 导入并启动 UI -----------------------------------------------------------
await import(pathToFileURL(path.join(gameRoot, 'dist', 'src', 'ui', 'main.js')).href);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const $ = (id) => window.document.getElementById(id);
const clickAct = (act) => {
  const btn = window.document.querySelector(`button[data-act="${act}"]`);
  if (!btn) throw new Error(`找不到按钮 data-act=${act}`);
  btn.click();
};
const assert = (cond, msg) => {
  if (!cond) {
    console.error('SMOKE FAIL:', msg);
    process.exitCode = 1;
    throw new Error(msg);
  }
  console.log('  ok -', msg);
};

// 手动泵几帧 rAF，让 canvas 绘制代码路径实际执行。
for (let i = 0; i < 5; i += 1) {
  const cb = rafCallback;
  rafCallback = null;
  cb?.(1000 + i * 120);
}

console.log('UI smoke: 初始渲染');
assert(window.document.querySelectorAll('.level-tab').length === 2, '渲染两个关卡标签');
assert($('budgetPips').childElementCount === 3, '第一关预算画了 3 个 pip');
assert($('timeline').children.length === 0, '初始时间轴为空');
assert($('turnText').textContent === '回合 0', '初始回合 0');
assert($('banner').hidden === true, '通关 banner 初始隐藏');

console.log('UI smoke: 点击方向按钮与倒走');
clickAct('right');
assert($('turnText').textContent === '回合 1', '点击 → 后回合变为 1');
assert($('timeline').children.length === 1, '时间轴出现 1 个回合条目');
assert($('timeline').textContent.includes('玩家向右移动'), '时间轴含中文事件描述');
clickAct('right');
assert($('turnText').textContent === '回合 2', '第二次 → 后回合为 2（玩家到岔口 (3,1)）');
clickAct('rewind1');
assert($('turnText').textContent === '回合 2', '倒走 1 步后新分支回合为 2（保留 T1 + 倒走帧）');
assert($('timeline').textContent.includes('影子 #1 诞生'), '倒走条目含影子诞生事件');

console.log('UI smoke: 键盘事件（向下撞墙也只推进回合、不改变位置）');
const playerBefore = $('timeline').textContent.includes('(2,1)');
window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
assert($('turnText').textContent === '回合 3', '键盘 ↓ 推进到回合 3');
assert($('timeline').textContent.includes('被墙挡住'), '撞墙产生 player-blocked 事件');
assert(playerBefore, '前置坐标就绪');

console.log('UI smoke: 重开');
clickAct('restart');
assert($('turnText').textContent === '回合 0', '重开后回合归零');
assert($('timeline').children.length === 0, '重开后时间轴清空');
assert($('budgetText').textContent === '0/3', '重开后预算清零');

console.log('UI smoke: 播放参考解法（真实定时器回放）');
clickAct('solution');
assert(!$('replayPanel').hidden, '回放面板出现');
assert($('rpTitle').textContent.includes('参考解法'), '回放标题为参考解法');

const deadline = Date.now() + 20000;
while (Date.now() < deadline && !$('rpMeta').textContent.includes('已通关')) {
  await sleep(250);
}
assert($('rpMeta').textContent.includes('帧 13/13'), `回放走到最后一帧（meta=${$('rpMeta').textContent}）`);
assert($('rpMeta').textContent.includes('已通关'), '回放末帧状态为已通关');
assert($('timeline').textContent.includes('影子 #1'), '回放时间轴包含影子事件');
assert($('timeline').textContent.includes('门 A 开启'), '回放时间轴包含开门事件');

// 泵帧绘制回放末帧
for (let i = 0; i < 3; i += 1) {
  const cb = rafCallback;
  rafCallback = null;
  cb?.(5000 + i * 120);
}

console.log('UI smoke: 回放控制');
$('rpPrev').click();
assert($('rpScrub').value === '12', '上一帧把进度调到 12');
$('rpExit').click();
assert($('replayPanel').hidden, '退出回放后面板隐藏');
assert($('turnText').textContent === '回合 0', '退出回放回到实时对局（重开后的干净局）');

console.log('UI smoke: 切换第二关');
const tabs = window.document.querySelectorAll('.level-tab');
tabs[1].click();
assert($('levelName').textContent.includes('双影接力'), '切换到第二关');
assert($('budgetPips').childElementCount === 8, '第二关预算 8 个 pip');
clickAct('solution');
const deadline2 = Date.now() + 24000;
while (Date.now() < deadline2 && !$('rpMeta').textContent.includes('已通关')) {
  await sleep(250);
}
assert($('rpMeta').textContent.includes('帧 21/21'), `第二关回放 21 帧（meta=${$('rpMeta').textContent}）`);
assert($('timeline').textContent.includes('影子 #2'), '第二关时间轴包含第二个影子');
$('rpExit').click();

console.log('\nUI SMOKE PASSED');
