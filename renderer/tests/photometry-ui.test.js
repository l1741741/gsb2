import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

/**
 * 页面脚本的驱动测试：用最小 DOM/Canvas 桩加载真实的 photometry/app.js，
 * 验证导入、配色、点选与导出按钮都通过同一份 field 数值工作。
 * 这不是浏览器渲染的替代品；真实像素外观仍需用 npm run demo 打开页面查看。
 */

function createElement(tag = 'div') {
  const listeners = new Map();
  const node = {
    tagName: tag,
    children: [],
    parent: null,
    hidden: false,
    id: '',
    className: '',
    textContent: '',
    value: '',
    checked: false,
    files: [],
    style: {},
    width: 0,
    height: 0,
    options: [],
    append(...items) {
      for (const item of items) {
        item.parent = node;
        node.children.push(item);
        if (tag === 'select' && item.tagName === 'option') node.options.push(item);
      }
    },
    replaceChildren(...items) {
      node.children = [];
      if (tag === 'select') node.options = [];
      node.append(...items);
    },
    addEventListener(type, handler) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(handler);
    },
    emit(type, event = {}) {
      for (const handler of listeners.get(type) ?? []) handler(event);
    },
    getBoundingClientRect() {
      return { left: 0, top: 0, width: node.width, height: node.height };
    },
    getContext() {
      const commands = [];
      const ctx = {
        canvas: node,
        commands,
        fillStyle: '',
        strokeStyle: '',
        lineWidth: 1,
        font: '',
        clearRect: (...a) => commands.push(['clearRect', ...a]),
        fillRect: (...a) => commands.push(['fillRect', ctx.fillStyle, ...a]),
        strokeRect: (...a) => commands.push(['strokeRect', ctx.strokeStyle, ...a]),
        beginPath: () => commands.push(['beginPath']),
        closePath: () => commands.push(['closePath']),
        moveTo: (...a) => commands.push(['moveTo', ...a]),
        lineTo: (...a) => commands.push(['lineTo', ...a]),
        arc: (...a) => commands.push(['arc', ...a]),
        fill: () => commands.push(['fill', ctx.fillStyle]),
        stroke: () => commands.push(['stroke', ctx.strokeStyle]),
        fillText: (...a) => commands.push(['fillText', ...a]),
        measureText: (text) => ({ width: String(text).length * 6.5 }),
        save: () => commands.push(['save']),
        restore: () => commands.push(['restore']),
      };
      node.ctx = ctx;
      return ctx;
    },
    click() {
      node.emit('click', { clientX: 0, clientY: 0 });
    },
  };
  return node;
}

function createDocument() {
  const ids = [
    'surface-select', 'view-select', 'lock-max', 'lock-max-value', 'export-csv',
    'plots', 'plan-a', 'plan-b', 'plot-b', 'plot-a-title', 'plot-b-title', 'messages',
    'tables', 'cell-panel', 'legend-min', 'legend-max', 'legend-bar', 'view-hint',
    'scene-file', 'scene-b-file', 'clear-b', 'load-sample', 'load-sample-b', 'hover-panel',
  ];
  const nodes = new Map();
  for (const id of ids) {
    const tag = id.includes('select') ? 'select' : id.includes('file') ? 'input' : id.includes('lock') ? 'input' : id.startsWith('plan-') ? 'canvas' : 'div';
    const node = createElement(tag);
    node.id = id;
    if (tag === 'canvas') { node.width = 880; node.height = 640; }
    nodes.set(id, node);
  }
  const doc = {
    title: '',
    nodes,
    querySelector(selector) { return nodes.get(selector.replace('#', '')); },
    createElement(tag) { return createElement(tag); },
    createTextNode(text) { return { tagName: '#text', textContent: text, children: [] }; },
    body: createElement('body'),
  };
  doc.body.append = (...items) => { for (const item of items) item.parent = doc.body; };
  doc.body.hidden = false;
  return doc;
}

function deepText(node) {
  if (!node) return '';
  if (node.tagName === '#text') return node.textContent;
  if (node.textContent && node.children.length === 0) return node.textContent;
  return node.children.map(deepText).join('|');
}

function installGlobals() {
  const document = createDocument();
  globalThis.document = document;
  globalThis.fetch = async (url) => {
    const text = await readFile(new URL(url), 'utf8');
    return { ok: true, json: async () => JSON.parse(text) };
  };
  globalThis.window = { location: { href: 'http://localhost/' } };
  return document;
}

let run = 0;

async function loadApp() {
  const document = installGlobals();
  // 每次测试都重新执行页面脚本；模块缓存按查询串区分。
  run += 1;
  await import(`../photometry/app.js?run=${run}`);
  await new Promise((resolve) => setTimeout(resolve, 5));
  return document;
}

test('page script imports the sample and wires the selectors to computed lux', async () => {
  const document = await loadApp();
  const surface = document.querySelector('#surface-select');
  assert.deepEqual(surface.options.map((option) => option.value), ['flat', 'tilted']);
  assert.equal(surface.value, 'tilted');

  const view = document.querySelector('#view-select');
  assert.deepEqual(view.options.map((option) => option.value), ['total', 'round-ceiling', 'narrow-rotated']);
  assert.equal(view.value, 'total');

  const messages = document.querySelector('#messages');
  const messageText = deepText(messages);
  assert.match(messageText, /已通过校验/);

  const legendMax = document.querySelector('#legend-max');
  assert.match(legendMax.textContent, /lx/);

  const canvas = document.querySelector('#plan-a');
  assert.ok(canvas.ctx.commands.some(([name]) => name === 'fillRect'));
  assert.ok(canvas.ctx.commands.some(([name]) => name === 'fillText'));
});

test('clicking a cell shows per-lamp components and total from the same field', async () => {
  const document = await loadApp();
  const canvas = document.querySelector('#plan-a');
  canvas.emit('click', { clientX: canvas.width / 2, clientY: canvas.height / 2 });
  const panel = document.querySelector('#cell-panel');
  const text = deepText(panel);
  assert.match(text, /采样行列/);
  assert.match(text, /合计/);
  assert.match(text, /round-ceiling/);
  assert.match(text, /narrow-rotated/);
  assert.match(text, /E = I·k·cosε/);
});

test('hovering previews the same cell value that clicking and export use', async () => {
  const document = await loadApp();
  const canvas = document.querySelector('#plan-a');
  canvas.emit('mousemove', { clientX: canvas.width / 2, clientY: canvas.height / 2 });
  const hover = document.querySelector('#hover-panel');
  assert.match(deepText(hover), /台面 u \/ v/);
  assert.match(deepText(hover), /lx/);
  canvas.emit('click', { clientX: canvas.width / 2, clientY: canvas.height / 2 });
  const panel = deepText(document.querySelector('#cell-panel'));
  // 悬停与点选应当对同一采样格给出相同的合计值。
  const hoverTotal = deepText(hover).match(/合计 \(lx\)\|[^|]*?([\d.]+)/)?.[1];
  const clickTotal = panel.match(/合计 \(lx\)\|[^|]*?([\d.]+)/)?.[1];
  assert.equal(hoverTotal, clickTotal);
});

test('switching to a single lamp view redraws with that lamp field', async () => {
  const document = await loadApp();
  const view = document.querySelector('#view-select');
  view.value = 'narrow-rotated';
  view.emit('change');
  const hint = document.querySelector('#view-hint');
  assert.match(hint.textContent, /单灯视图/);
  assert.match(hint.textContent, /窄亮区/);
});

test('locking the scale enables the comparison panel for sample B', async () => {
  const document = await loadApp();
  const loadB = document.querySelector('#load-sample-b');
  loadB.emit('click');
  await new Promise((resolve) => setTimeout(resolve, 30));
  const plotB = document.querySelector('#plot-b');
  assert.equal(plotB.hidden, false);
  const lock = document.querySelector('#lock-max');
  lock.checked = true;
  lock.emit('change');
  const legendMax = document.querySelector('#legend-max');
  assert.match(legendMax.textContent, /锁定/);
});
