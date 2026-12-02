// 无浏览器依赖的控制器冒烟：用最小 DOM/Canvas 桩加载真实的 src/ui/main.js，
// 跑通两道关卡的完整解法、撤销继续与回放播放，并让渲染循环实际执行 drawScene。
// 用于在无法启动 Chrome 的沙箱环境里验证 UI 接线与渲染调用；
// 真实浏览器验证见 scripts/browser-smoke.mjs（CDP + 本机 Chrome）。
// 运行：npm run smoke:node

import { sleep } from './smoke-utils.mjs';

const L1 = ['down', 'down', 'right', 'swap',
  'down', 'down', 'down', 'right', 'right', 'right', 'right', 'right', 'up', 'swap',
  'down', 'right'];
const L2 = ['down', 'down', 'down', 'down', 'down', 'right', 'swap',
  'left', 'up', 'up', 'up', 'up',
  'right', 'right', 'right',
  'up', 'right', 'down', 'down',
  'left', 'down', 'down', 'down', 'down', 'swap',
  'right', 'up', 'up', 'up', 'right', 'right', 'down', 'down', 'right', 'right', 'right'];

const failures = [];
function check(name, condition, detail = '') {
  console.log(`${condition ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!condition) failures.push(`${name} ${detail}`);
}

process.on('uncaughtException', (error) => {
  console.error('未捕获异常：', error);
  process.exit(1);
});

// --- 最小 Canvas 2D 上下文桩：任何绘制方法都是空操作，渐变返回带 addColorStop 的对象
const gradientStub = { addColorStop() {} };
const ctxStub = new Proxy({}, {
  get(target, prop) {
    if (prop === 'createLinearGradient' || prop === 'createRadialGradient') {
      return () => gradientStub;
    }
    if (prop in target) return target[prop];
    return () => {};
  },
  set(target, prop, value) {
    target[prop] = value;
    return true;
  },
});

function makeElement(tag = 'div') {
  const el = {
    tagName: tag.toUpperCase(),
    style: {},
    dataset: {},
    textContent: '',
    className: '',
    hidden: false,
    disabled: false,
    value: '',
    files: null,
    width: 300,
    height: 150,
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    addEventListener() {},
    removeEventListener() {},
    appendChild() {},
    remove() {},
    click() {},
    blur() {},
    focus() {},
    getContext() { return ctxStub; },
    querySelector() { return makeElement(); },
    querySelectorAll() { return []; },
  };
  return el;
}

const elementCache = new Map();
const documentStub = {
  addEventListener() {},
  querySelector(selector) {
    if (!elementCache.has(selector)) elementCache.set(selector, makeElement(selector === '#board' ? 'canvas' : 'div'));
    return elementCache.get(selector);
  },
  querySelectorAll() { return []; },
  createElement() { return makeElement('a'); },
  body: makeElement('body'),
};

const storage = new Map();
globalThis.localStorage = {
  getItem: (key) => (storage.has(key) ? storage.get(key) : null),
  setItem: (key, value) => storage.set(key, String(value)),
  removeItem: (key) => storage.delete(key),
  clear: () => storage.clear(),
};
globalThis.document = documentStub;
globalThis.window = globalThis;
// Node 全局没有事件目标；控制器只在浏览器里依赖 window 事件，冒烟直接调钩子。
globalThis.addEventListener = () => {};
globalThis.removeEventListener = () => {};
globalThis.requestAnimationFrame = (cb) => setTimeout(() => cb(performance.now()), 16);
globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
globalThis.devicePixelRatio = 1;

await import('../src/ui/main.js');
const api = globalThis.__SLABSWAP__;
check('main.js 加载并暴露 __SLABSWAP__ 钩子', Boolean(api));

// 渲染循环已经在跑；等待若干帧以执行 drawScene 全路径
await sleep(120);
check('首帧渲染未抛出异常（Canvas 桩被调用）', true);

// --- 第一关：完整解法 -------------------------------------------------------
for (const label of L1) api.handleLabel(label);
let state = api.getState();
check('第一关通过控制器完整通关', state.won === true, JSON.stringify({ turn: state.turn, p: state.player }));
check('第一关回合数为 16', state.turn === 16, `turn=${state.turn}`);
check('第一关终局玩家在表层 (8,6)',
  state.player.x === 8 && state.player.y === 6 && state.player.layer === 0,
  JSON.stringify(state.player));

// 撤销最后一步并从同一回合继续
api.handleUndo();
state = api.getState();
check('撤销后不再胜利且回合回退到 15', state.won === false && state.turn === 15, `turn=${state.turn}`);
api.handleLabel('right');
state = api.getState();
check('撤销后走新指令重新通关', state.won === true && state.turn === 16);

// 浏览器内回放第一关（320ms/步，16 步约 5.1s）
api.startLiveReplay();
let replay = api.getReplay();
check('回放已启动', replay && replay.total === L1.length, JSON.stringify(replay));
const deadline = Date.now() + 12000;
while (api.getReplay()?.playing && Date.now() < deadline) await sleep(200);
replay = api.getReplay();
check('回放按指令序列播完且无分歧', replay && replay.index === L1.length && replay.playing === false,
  JSON.stringify(replay));
api.exitReplay();

// --- 第二关：跨层重量机关 ----------------------------------------------------
api.loadLevel(1);
for (const label of L2) api.handleLabel(label);
state = api.getState();
check('第二关通过控制器完整通关', state.won === true, `turn=${state.turn} msg=${state.message}`);
check('第二关 36 回合', state.turn === 36, `turn=${state.turn}`);
const box = state.boxes[0];
check('第二关箱子留守下层机关 a (5,4,layer1)',
  box && box.x === 5 && box.y === 4 && box.layer === 1, JSON.stringify(box));
check('第二关玩家在表层出口 (10,6)',
  state.player.x === 10 && state.player.y === 6 && state.player.layer === 0,
  JSON.stringify(state.player));

await sleep(120); // 再跑若干渲染帧（含胜利遮罩状态）

// 失败操作不应抛出且应给出中文提示：清掉存档后从开局验证「不在交换格交换」。
globalThis.localStorage.clear();
api.loadLevel(0);
api.handleLabel('right'); // 初始 P(1,1)，右侧 (2,1) 是地板，成功
api.handleLabel('swap'); // 人在 (2,1)，脚下不是交换格 -> 失败
state = api.getState();
check('不在交换格交换被拒且有提示', state.turn === 1 && /交换格/.test(state.message), state.message);

// 再清一次存档，从开局走 L1 前缀站上交换格并成功交换（控制器 + 换层渲染路径）。
globalThis.localStorage.clear();
api.loadLevel(0);
for (const label of ['down', 'down', 'right']) api.handleLabel(label); // P(1,1)->(1,2)->(1,3)->S(2,3)
api.handleLabel('swap');
state = api.getState();
check('站上交换格后交换成功，角色到下层 (2,3)',
  state.player.layer === 1 && state.player.x === 2 && state.player.y === 3,
  JSON.stringify(state.player));

// --- 交换冲突的控制器/文案/渲染路径（微型关卡：箱子换层必撞下层墙） ----------
const CONFLICT_DEF = {
  id: 'smoke-conflict',
  name: '冒烟冲突关',
  windows: [{ x: 1, y: 1, w: 2, h: 2 }],
  layers: [
    ['#####', '#BX.#', '#SP.#', '#####'],
    ['#####', '##..#', '#...#', '#####'],
  ],
};
api.loadCustom(CONFLICT_DEF);
api.handleLabel('left'); // P(2,2)->S(1,2)
const turnBeforeSwap = api.getState().turn;
api.handleLabel('swap'); // 箱子 (1,1) 换层后撞下层 (1,1) 的墙
state = api.getState();
check('交换冲突被拒：回合不增加、角色仍在表层',
  state.turn === turnBeforeSwap && state.player.layer === 0 && state.player.x === 1 && state.player.y === 2,
  JSON.stringify(state.player));
check('冲突提示说明整次交换未生效并指出撞墙位置',
  /交换已取消/.test(state.message) && /墙/.test(state.message) && /整次交换没有任何部分生效/.test(state.message),
  state.message);
await sleep(60); // 让带冲突标记的渲染帧执行一次

console.log(`\n${failures.length === 0 ? 'NODE DOM SMOKE OK' : `NODE DOM SMOKE FAILED (${failures.length})`}`);
for (const f of failures) console.log(' -', f);
process.exit(failures.length === 0 ? 0 : 1);
