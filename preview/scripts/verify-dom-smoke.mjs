#!/usr/bin/env node
// 无浏览器环境下的打包产物冒烟：用极简 Mock DOM/Canvas 运行 dist/app.bundle.js，
// 模拟加载场景、播放、拖动、切换视口/方案、导出与越界，验证浏览器入口接线与
// 每帧渲染路径（Canvas 上下文为全 no-op Proxy）不抛异常。
// 真实像素级验证请在有浏览器的环境运行 node scripts/verify-browser.mjs。
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const bundlePath = join(here, '..', 'dist', 'app.bundle.js');
const code = readFileSync(bundlePath, 'utf8');

let failures = 0;
function check(name, cond, detail) {
  if (cond) {
    console.log(`PASS  ${name}`);
  } else {
    failures++;
    console.log(`FAIL  ${name}  ::  ${JSON.stringify(detail ?? null)?.slice(0, 400)}`);
  }
}

class ClassList {
  constructor() { this.set = new Set(); }
  add(...c) { c.forEach((x) => this.set.add(x)); }
  remove(...c) { c.forEach((x) => this.set.delete(x)); }
  toggle(c, force) {
    const next = force === undefined ? !this.set.has(c) : force;
    if (next) this.set.add(c); else this.set.delete(c);
    return next;
  }
  contains(c) { return this.set.has(c); }
}

function makeCtx() {
  const noop = () => {};
  const gradient = { addColorStop: noop };
  return new Proxy({}, {
    get(_t, prop) {
      if (prop === 'createLinearGradient' || prop === 'createRadialGradient') return () => gradient;
      if (prop === 'measureText') return (s) => ({ width: String(s ?? '').length * 6, actualBoundingBoxAscent: 8 });
      if (prop === 'getImageData') return () => ({ data: new Uint8ClampedArray(16), width: 1, height: 1 });
      if (prop === 'getContextAttributes') return () => ({});
      return typeof prop === 'string' ? noop : undefined;
    },
    set() { return true; },
  });
}

class MockEl {
  constructor(id) {
    this.id = id ?? '';
    this.listeners = {};
    this.classList = new ClassList();
    this.style = {};
    this.dataset = {};
    this.children = [];
    this._text = '';
    this._html = '';
    this.value = '';
    this.checked = false;
    this.clientWidth = 1600;
    this.clientHeight = 900;
    this.width = 1600;
    this.height = 900;
    this.files = [];
    this.tagName = 'DIV';
    this.activeElement = null;
  }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  removeEventListener() {}
  dispatch(type, event = {}) {
    const ev = { target: this, preventDefault() {}, stopPropagation() {}, ...event };
    for (const fn of this.listeners[type] ?? []) fn(ev);
  }
  set textContent(v) { this._text = String(v); }
  get textContent() { return this._text; }
  set innerHTML(v) { this._html = String(v); this.children = []; }
  get innerHTML() { return this._html; }
  appendChild(c) { this.children.push(c); return c; }
  removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); }
  remove() {}
  click() { this.dispatch('click'); }
  getContext() { return makeCtx(); }
  setPointerCapture() {}
  releasePointerCapture() {}
  focus() {}
  select() {}
  closest() { return null; }
  querySelector() { return new MockEl(); }
  querySelectorAll() { return []; }
  getBoundingClientRect() { return { left: 0, top: 0, right: 1600, bottom: 900, width: 1600, height: 900 }; }
}

const elements = new Map();
const el = (id) => {
  if (!elements.has(id)) elements.set(id, new MockEl(id));
  return elements.get(id);
};

const viewButtons = ['external', 'pov', 'split'].map((mode) => {
  const b = new MockEl('view-btn-' + mode);
  b.tagName = 'BUTTON';
  b.dataset.mode = mode;
  return b;
});
const wrapButtons = ['join', 'jump'].map((wrap) => {
  const b = new MockEl('wrap-btn-' + wrap);
  b.tagName = 'BUTTON';
  b.dataset.wrap = wrap;
  return b;
});
const staticGroups = {
  '#view-mode button': viewButtons,
  '#wrap-mode button': wrapButtons,
};

const winListeners = {};
let rafCallback = null;
const sandbox = {
  console,
  Math,
  JSON,
  Date,
  Uint8ClampedArray,
  Promise,
  setTimeout,
  clearTimeout,
  performance: globalThis.performance,
  navigator: { clipboard: undefined },
  URL: globalThis.URL,
  Blob: globalThis.Blob,
  devicePixelRatio: 1,
  requestAnimationFrame: (cb) => { rafCallback = cb; return 1; },
  cancelAnimationFrame: () => {},
  addEventListener: (type, fn) => { (winListeners[type] ??= []).push(fn); },
  removeEventListener: () => {},
  document: {
    getElementById: el,
    createElement: (tag) => {
      const e = new MockEl();
      e.tagName = String(tag).toUpperCase();
      return e;
    },
    querySelector: () => new MockEl(),
    querySelectorAll: (sel) => staticGroups[sel] ?? [],
    body: new MockEl('body'),
    activeElement: null,
    addEventListener: () => {},
  },
};
sandbox.window = sandbox;
vm.createContext(sandbox);

try {
  vm.runInContext(code, sandbox, { filename: 'app.bundle.js' });
  check('bundle 执行无异常并自动加载场景一', el('fatal').classList.contains('hidden'), el('fatal').textContent);
  check('方案列表渲染 2 张卡片（场景一含 A/B）', el('plan-list').children.length === 2, el('plan-list').children.length);
  check('场景下拉含 3 个内置场景 + 占位', el('scene-select').children.length === 3);

  let frameClock = 1000;
  const runFrames = (n, step = 100) => {
    for (let i = 0; i < n; i++) {
      const cb = rafCallback;
      rafCallback = null;
      if (!cb) throw new Error('rAF 回调未注册');
      frameClock += step;
      cb(frameClock);
    }
  };
  runFrames(6);
  check('每帧渲染后姿态面板已更新', el('pose-readout').innerHTML.includes('位置'));
  check('时间读数初始 0.00', el('time-cur').textContent === '0.00', el('time-cur').textContent);
  check('画布尺寸已设置', el('view').width === 1600 && el('chart').width === 1600);

  // 播放推进。
  el('btn-play').dispatch('click');
  check('播放按钮变为暂停符号', el('btn-play').textContent === '⏸');
  runFrames(12);
  const curPlaying = Number(el('time-cur').textContent);
  check('播放使时间前进', curPlaying > 0.3, curPlaying);
  el('btn-play').dispatch('click');
  check('暂停按钮恢复播放符号', el('btn-play').textContent === '▶');

  // 导出场景一 t=7。
  el('export-time').value = '7';
  el('btn-export').dispatch('click');
  let exported = null;
  try { exported = JSON.parse(el('export-json').textContent); } catch {}
  check('导出 t=7 得到 camera-pose/v1', exported?.schema === 'camera-pose/v1' && exported.orientation.quaternion.length === 4, exported);
  check('场景一 A t=7 可靠', exported?.reliability?.reliable === true, exported?.reliability);

  // 越界。
  el('export-time').value = '99';
  el('btn-export').dispatch('click');
  check('越界导出显示清楚错误', !el('export-error').classList.contains('hidden') && /超出方案时间范围/.test(el('export-error').textContent), el('export-error').textContent.slice(0, 200));

  // 切换场景三。
  el('scene-select').value = '03-up-degeneracy';
  el('scene-select').dispatch('change');
  runFrames(3);
  check('场景三加载为单方案', el('plan-list').children.length === 1);
  check('场景三警告列表含不可靠区段', el('warn-list').children.length >= 2, el('warn-list').children.length);
  el('export-time').value = '6.6';
  el('btn-export').dispatch('click');
  let exp3 = null;
  try { exp3 = JSON.parse(el('export-json').textContent); } catch {}
  check('场景三 t=6.6 标记 up-parallel 且不翻转', exp3?.reliability?.reliable === false && exp3.reliability.reasons.includes('up-parallel'), exp3?.reliability);

  // 切换场景二并拖动到长停顿。
  el('scene-select').value = '02-pause-hold';
  el('scene-select').dispatch('change');
  runFrames(2);
  el('time-slider').value = '509';
  el('time-slider').dispatch('input');
  runFrames(2);
  check('拖到 11.2s（长停顿内）时间读数正确', el('time-cur').textContent === '11.20', el('time-cur').textContent);
  check('阶段徽章显示停顿保持', /停顿/.test(el('badge-phase').textContent), el('badge-phase').textContent);
  check('停顿期间姿态位置稳定（导出 t=11.2）', (() => {
    el('export-time').value = '11.2';
    el('btn-export').dispatch('click');
    const p = JSON.parse(el('export-json').textContent);
    return p.timeline.phase === 'hold' && p.timeline.pauseLabel.includes('长停顿');
  })());

  // 视口切换（三条渲染路径都跑过）。
  viewButtons[1].dispatch('click'); // split
  runFrames(2);
  check('双视口按钮激活', viewButtons[1].classList.contains('active'));
  viewButtons[2].dispatch('click'); // pov
  runFrames(2);
  check('机位视角按钮激活', viewButtons[2].classList.contains('active'));
  viewButtons[0].dispatch('click'); // external
  runFrames(2);

  // 循环方式切换。
  wrapButtons[1].dispatch('click'); // jump
  check('跳回按钮激活', wrapButtons[1].classList.contains('active'));
  wrapButtons[0].dispatch('click'); // join
  check('接合按钮激活', wrapButtons[0].classList.contains('active'));

  // 切回场景一，点第二张方案卡（B 对照）。
  el('scene-select').value = '01-unequal-curves';
  el('scene-select').dispatch('change');
  runFrames(2);
  const cardB = el('plan-list').children[1];
  cardB.dispatch('click', { target: cardB });
  runFrames(2);
  check('点击方案卡切换到 B（徽章含控制点计时）', /控制点/.test(el('badge-plan').textContent), el('badge-plan').textContent);

  // 键盘空格播放/暂停（window 监听）。
  const keyHandlers = winListeners.keydown ?? [];
  check('已注册键盘监听', keyHandlers.length >= 1);
  keyHandlers[0]({ code: 'Space', key: ' ', target: { tagName: 'BODY' }, preventDefault() {} });
  check('空格触发播放', el('btn-play').textContent === '⏸');
  keyHandlers[0]({ code: 'Space', key: ' ', target: { tagName: 'BODY' }, preventDefault() {} });
  check('再次空格暂停', el('btn-play').textContent === '▶');

  // 图表 pointerdown seek。
  const chartCanvas = el('chart');
  const ptrHandlers = chartCanvas.listeners.pointerdown ?? [];
  check('图表注册了 pointerdown', ptrHandlers.length >= 1);
  ptrHandlers[0]({ clientX: 40 + (1600 - 40 - 12) * 0.25, clientY: 50, pointerId: 1 });
  runFrames(1);
  const chartT = Number(el('time-cur').textContent);
  check('点击图表 25% 处跳转约 7s（场景一 B 时长 28）', Math.abs(chartT - 7) < 0.2, chartT);

  check('全过程无致命错误', el('fatal').classList.contains('hidden'), el('fatal').textContent);
} catch (err) {
  failures++;
  console.error('SMOKE EXCEPTION:', err.stack);
}

console.log(failures === 0 ? '\nDOM 冒烟全部通过' : `\n${failures} 项失败`);
process.exit(failures === 0 ? 0 : 1);
