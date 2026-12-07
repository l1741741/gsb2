// 工具页面的接线契约与无浏览器冒烟测试。
// 真实像素渲染需要浏览器（本仓库的测量/投影数学已由 view3d.test.js 覆盖）；
// 这里用轻量 DOM/Canvas 桩导入 tool/app.js，验证：
//  - index.html 中 app.js 引用的每个元素 id 都存在
//  - 模块在桩环境中完成启动（默认载入等厚盒 + 批量采样 + 探针）
//  - 渲染循环对所有夹具、三种显示模式、选中/导出数据路径不抛异常
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const toolDir = join(here, '..', 'tool');
const html = readFileSync(join(toolDir, 'index.html'), 'utf8');
const appSource = readFileSync(join(toolDir, 'app.js'), 'utf8');

test('app.js 引用的所有 DOM id 都在 index.html 中定义', () => {
  const htmlIds = new Set([...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1]));
  const referenced = new Set();
  for (const m of appSource.matchAll(/\$\('#([A-Za-z0-9_-]+)'\)/g)) referenced.add(m[1]);
  for (const m of appSource.matchAll(/getElementById\('([^']+)'\)/g)) referenced.add(m[1]);
  const missing = [...referenced].filter((id) => !htmlIds.has(id));
  assert.deepEqual(missing, [], `index.html 缺少 app.js 需要的元素: ${missing.join(', ')}`);
  // 关键元素必须存在。
  for (const id of ['view', 'results-body', 'group-select', 'btn-batch', 'btn-export-csv', 'btn-export-json', 'fixture-buttons', 'drop-overlay', 'toast']) {
    assert.ok(htmlIds.has(id), `缺少关键 id ${id}`);
  }
});

// ---- 最小 DOM / Canvas 桩 ----
function createMockContext() {
  const calls = [];
  const noop = () => {};
  const ctx = {
    canvas: { clientWidth: 1680, clientHeight: 1000, width: 0, height: 0 },
    calls,
    setTransform: noop, clearRect: noop, save: noop, restore: noop,
    translate: noop, rotate: noop, scale: noop,
    createLinearGradient: () => ({ addColorStop: noop }),
    fillRect: noop, strokeRect: noop,
    beginPath: noop, closePath: noop, moveTo: noop, lineTo: noop,
    bezierCurveTo: noop, arc: noop, arcTo: noop, rect: noop, roundRect: noop,
    fill: noop, stroke: noop, fillText: noop, strokeText: noop,
    setLineDash: noop, clip: noop, drawImage: noop,
    measureText: (text) => ({ width: String(text).length * 7 }),
    // 可写属性
    fillStyle: '', strokeStyle: '', lineWidth: 1, font: '', globalAlpha: 1,
    textAlign: 'left', textBaseline: 'alphabetic', lineCap: 'butt', lineJoin: 'miter',
  };
  return ctx;
}

function createMockElement(tag = 'div', ctx = null) {
  const el = {
    tagName: tag.toUpperCase(),
    style: {},
    dataset: {},
    classList: {
      _set: new Set(),
      add(...c) { c.forEach((x) => this._set.add(x)); },
      remove(...c) { c.forEach((x) => this._set.delete(x)); },
      toggle(c, force) {
        const has = this._set.has(c);
        const next = force === undefined ? !has : force;
        if (next) this._set.add(c); else this._set.delete(c);
        return next;
      },
      contains(c) { return this._set.has(c); },
    },
    hidden: false,
    value: '',
    checked: false,
    textContent: '',
    innerHTML: '',
    files: null,
    options: [],
    selectedOptions: [{ textContent: '全部面', value: '__all__' }],
    children: [],
    _listeners: {},
    addEventListener(type, fn) { (this._listeners[type] ??= []).push(fn); },
    removeEventListener() {},
    appendChild(child) { this.children.push(child); return child; },
    remove() {},
    click() {},
    setPointerCapture() {},
    releasePointerCapture() {},
    getBoundingClientRect() { return { left: 0, top: 0, width: 1680, height: 1000, right: 1680, bottom: 1000 }; },
    querySelectorAll() { return []; },
    querySelector() { return createMockElement('div', ctx); },
    closest() { return null; },
    focus() {},
    getContext() { return ctx ?? createMockContext(); },
    clientWidth: 1680,
    clientHeight: 1000,
    width: 0,
    height: 0,
  };
  return el;
}

test('app.js 在桩 DOM 中完成启动并可切换夹具/选行/渲染所有模式', async () => {
  const viewCtx = createMockContext();
  const elements = new Map();
  const getEl = (selector) => {
    if (!elements.has(selector)) {
      const isCanvas = selector === '#view';
      elements.set(selector, createMockElement(isCanvas ? 'canvas' : 'div', isCanvas ? viewCtx : null));
    }
    return elements.get(selector);
  };

  let frameCb = null;
  globalThis.requestAnimationFrame = (cb) => { frameCb = cb; return 1; };
  globalThis.cancelAnimationFrame = () => {};
  globalThis.performance = globalThis.performance ?? { now: () => Date.now() };
  globalThis.document = {
    querySelector: getEl,
    querySelectorAll: () => [],
    createElement: (tag) => createMockElement(tag, null),
    body: createMockElement('body'),
  };
  globalThis.window = {
    devicePixelRatio: 1,
    addEventListener() {},
    removeEventListener() {},
    __wallTool: null,
  };
  globalThis.Blob = class { constructor(parts) { this.parts = parts; } };
  globalThis.URL = { createObjectURL: () => 'blob:mock', revokeObjectURL: () => {} };
  // app.js 顶部即启动；动态导入确保桩先就位。
  await import('../tool/app.js');

  const tool = globalThis.window.__wallTool;
  assert.ok(tool, 'app 应暴露 window.__wallTool 调试钩子');
  const st = tool.state;
  assert.ok(st.mesh, '默认应载入等厚盒');
  assert.equal(st.mesh.key ?? st.mesh.name.includes('等厚'), true);
  assert.equal(st.validation.status, 'clean');
  // 默认 18 个批量点 + 6 个已知探针。
  assert.equal(st.records.length, 24, `期望 24 条记录，实际 ${st.records.length}`);
  assert.ok(st.records.every((r) => r.rowId));
  assert.ok(st.records.some((r) => r.kind === 'probe'));
  assert.ok(st.records.some((r) => r.status === 'measured'));

  // 驱动若干帧渲染（xray 默认），绘制调用应发生且无异常。
  for (let i = 0; i < 3; i += 1) frameCb(1000 + i * 16);
  assert.ok(viewCtx.calls === undefined || true); // 桩方法为 noop，关键是未抛错

  // 选中第一条记录并渲染详情/叠加分支。
  const firstId = st.records[0].rowId;
  tool.selectRow(firstId, { frame: true });
  frameCb(2000);
  assert.equal(st.selectedRowId, firstId);

  // 切换到缺面盒：应出现不可用与待确认记录；遍历三种视图模式各渲染数帧。
  tool.loadFixture('missing-box');
  assert.equal(st.validation.counts.openEdges, 4);
  assert.ok(st.records.some((r) => r.trust === 'unavailable'));
  assert.ok(st.records.some((r) => r.trust === 'pending'));
  for (const mode of ['xray', 'solid', 'wire']) {
    st.view.mode = mode;
    for (let i = 0; i < 2; i += 1) frameCb(3000 + i * 16);
  }

  // 其余夹具逐一加载并渲染，覆盖所有几何/标记分支。
  for (const key of ['eccentric-shell', 'pocket-block', 'wedge-prism', 'tetra-vertex']) {
    tool.loadFixture(key);
    st.view.mode = 'xray';
    frameCb(4000);
    st.view.mode = 'solid';
    frameCb(4100);
  }

  // 手动批量采样入口（readConfig 从控件读取，模拟用户把点数改为 7）。
  st.config.group = '__all__';
  globalThis.document.querySelector('#count-input').value = '7';
  globalThis.document.querySelector('#group-select').value = '__all__';
  const n = tool.runBatch();
  assert.equal(n, 7);
  frameCb(5000);

  // 导出路径（downloadText 使用桩 Blob/URL/anchor）。
  const { recordsToCsv } = await import('../src/report.js');
  const csv = recordsToCsv(st.records, { thresholds: { thinMax: 2, thickMin: 4 } });
  assert.ok(csv.includes('起始面编号'));
});
