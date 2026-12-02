// 浏览器应用接线冒烟：用最小 DOM/Canvas 桩在 Node 中真实执行 src/web/app.js，
// 验证初始化、样例载入、Canvas 渲染管线调用、模拟指针点击 -> 泛洪 -> 统计、
// 以及自检结果渲染。核心几何正确性由其他测试与 selfcheck 覆盖，这里只验证 UI 接线。
import test from 'node:test';
import assert from 'node:assert/strict';

function makeCtx() {
  const gradient = { addColorStop() {} };
  const target = {
    canvas: { width: 1000, height: 700 },
    createLinearGradient: () => gradient,
    createRadialGradient: () => gradient,
    measureText: () => ({ width: 10 }),
  };
  return new Proxy(target, {
    get(t, prop) {
      if (prop in t) return t[prop];
      return typeof prop === 'string' ? () => {} : undefined;
    },
    set(t, prop, value) { t[prop] = value; return true; },
  });
}

class FakeElement {
  constructor(tag = 'div') {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.listeners = {};
    this._classes = new Set();
    this.classList = {
      add: (...c) => c.forEach((x) => this._classes.add(x)),
      remove: (...c) => c.forEach((x) => this._classes.delete(x)),
      toggle: (c, force) => {
        const on = force === undefined ? !this._classes.has(c) : force;
        if (on) this._classes.add(c); else this._classes.delete(c);
        return on;
      },
      contains: (c) => this._classes.has(c),
    };
    this.style = {};
    this.dataset = {};
    this._text = '';
    this._html = '';
    this.value = '';
    this.checked = false;
    this.clientWidth = 0;
    this.clientHeight = 0;
    this.parentElement = null;
  }
  get textContent() { return this._text; }
  set textContent(v) { this._text = String(v); }
  get innerHTML() { return this._html; }
  set innerHTML(v) { this._html = String(v); this.children = []; }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  removeEventListener() {}
  dispatch(type, event = {}) {
    event.type = type;
    for (const fn of [...(this.listeners[type] ?? [])]) fn(event);
  }
  appendChild(child) { this.children.push(child); return child; }
  remove() {}
  setPointerCapture() {}
  releasePointerCapture() {}
  getBoundingClientRect() {
    return { left: 0, top: 0, right: this.clientWidth, bottom: this.clientHeight, width: this.clientWidth, height: this.clientHeight };
  }
  getContext() { return makeCtx(); }
}

function installDomShim() {
  const byId = new Map();
  const stage = new FakeElement('main');
  stage.clientWidth = 1000;
  stage.clientHeight = 700;
  const documentShim = {
    body: new FakeElement('body'),
    getElementById(id) {
      if (!byId.has(id)) {
        const el = new FakeElement(id);
        if (id === 'canvas-view') {
          el.tagName = 'CANVAS';
          el.clientWidth = 1000;
          el.clientHeight = 700;
          el.width = 1000;
          el.height = 700;
          el.parentElement = stage;
        }
        if (id === 'angle-range') el.value = '40';
        if (id === 'stl-unit') el.value = 'mm';
        if (id === 'display-unit') el.value = 'auto';
        if (/^(opt-|disp-)/.test(id)) el.checked = true;
        byId.set(id, el);
      }
      return byId.get(id);
    },
    createElement(tag) {
      const el = new FakeElement(tag);
      if (tag === 'canvas') { el.clientWidth = 300; el.clientHeight = 150; }
      return el;
    },
    querySelectorAll(sel) {
      if (sel === '.tool-btn') {
        return ['grow-replace', 'grow-add', 'grow-sub', 'face'].map((tool) => {
          const b = new FakeElement('button');
          b.dataset.tool = tool;
          return b;
        });
      }
      if (sel === '.presets button') {
        return ['0', '30', '60', '180'].map((angle) => {
          const b = new FakeElement('button');
          b.dataset.angle = angle;
          return b;
        });
      }
      return [];
    },
  };

  const win = { devicePixelRatio: 1, innerWidth: 1200, innerHeight: 800, _listeners: {} };
  win.addEventListener = (type, fn) => { (win._listeners[type] ??= []).push(fn); };
  win.removeEventListener = () => {};

  const storage = new Map();
  globalThis.window = win;
  globalThis.document = documentShim;
  globalThis.requestAnimationFrame = (cb) => { queueMicrotask(() => cb(performance.now())); return 1; };
  globalThis.cancelAnimationFrame = () => {};
  globalThis.ResizeObserver = class { constructor(cb) { this.cb = cb; } observe() {} unobserve() {} disconnect() {} };
  globalThis.localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
  };
  globalThis.URL = { createObjectURL: () => 'blob:smoke', revokeObjectURL() {} };
  return { win, documentShim };
}

test('app.js 在 DOM 桩中初始化并完成点击选面与自检渲染', async () => {
  const { win, documentShim } = installDomShim();
  await import('../src/web/app.js');
  await new Promise((r) => setTimeout(r, 300));

  assert.ok(win.CoatingApp, '应用把调试句柄挂到 window.CoatingApp');
  const state = win.CoatingApp.state;
  assert.ok(state.model, '启动时自动载入第一个样例（通孔铸件）');
  assert.equal(state.model.totalFaces, 64);

  const list = documentShim.getElementById('selfcheck-list');
  assert.equal((list.innerHTML.match(/sc-row/g) ?? []).length, 134, '自检列表渲染 134 条断言');
  assert.match(documentShim.getElementById('selfcheck-summary').textContent, /全部通过/);

  // 点击通孔样例顶面中心格的种子三角面（face 16，标签 top-cell-1-2 的第一个三角）。
  const cam = state.camera;
  const node = state.model.nodes[0];
  const seedFace = 16;
  const c = [
    node.faceCentroid[seedFace * 3],
    node.faceCentroid[seedFace * 3 + 1],
    node.faceCentroid[seedFace * 3 + 2],
  ];
  const { projectPoint } = await import('../src/core/camera.js');
  const proj = projectPoint(cam, c, 1000, 700);
  assert.ok(proj);

  const canvas = documentShim.getElementById('canvas-view');
  const click = (overrides = {}) => {
    const ev = {
      pointerId: 1, button: 0, clientX: proj.x, clientY: proj.y,
      shiftKey: false, altKey: false, preventDefault() {}, ...overrides,
    };
    canvas.dispatch('pointerdown', ev);
    canvas.dispatch('pointerup', ev);
  };

  click();
  // 默认规则（40° + 分组 + 标注边界）：种子位于标注缝北侧顶排，扩展被青色标注缝挡住，
  // 得到顶排三块 = 6 面、100×20 矩形（面积 2000、边界 240）。
  assert.equal(state.selection.size, 6, '默认标注停止规则下只选标注分区顶排 6 面');
  assert.ok(Math.abs(state.stats.areaUnit2 - 2000) < 1e-6, `标注分区面积 2000，实际 ${state.stats.areaUnit2}`);
  assert.ok(Math.abs(state.stats.boundaryLengthUnit - 240) < 1e-6, '标注分区边界 240');
  assert.match(documentShim.getElementById('stat-area').textContent.replace(/,/g, ''), /^2000(\.\d+)?$/);

  // 关闭“标注边界停止”后同一点击：扩展覆盖整个顶面框架 16 面（5400 / 420）。
  documentShim.getElementById('opt-anno').checked = false;
  click();
  assert.equal(state.selection.size, 16, '关闭标注停止后选出整个顶面框架 16 面');
  assert.ok(Math.abs(state.stats.areaUnit2 - 5400) < 1e-6, `面积 5400，实际 ${state.stats.areaUnit2}`);
  assert.ok(Math.abs(state.stats.boundaryLengthUnit - 420) < 1e-6, '边界 420（外轮廓+孔环）');
  assert.match(documentShim.getElementById('stat-area').textContent.replace(/,/g, ''), /^5400(\.\d+)?$/);

  // Alt+点击同一种子 = 减选扩展，扣掉同样的 16 面 -> 空选区。
  click({ altKey: true });
  assert.equal(state.selection.size, 0, 'Alt 减选把刚选出的顶面区域扣除');

  // 切到单脸点选工具并点击 -> 恰好选中 1 面。
  state.tool = 'face';
  click();
  assert.equal(state.selection.size, 1);
});
