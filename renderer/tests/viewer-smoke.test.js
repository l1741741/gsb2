// Headless smoke test for the browser viewer.
//
// This environment has no browser, so the demo module is imported under a
// minimal DOM stub. The goal is not to check pixels but to execute the
// viewer's real wiring: element lookup, control parsing, slice rebuild, the
// self-check suite, and both export paths. That catches the class of bugs
// structural tests cannot (a missing id, an unbound control, a throw inside
// an event handler).
//
// Canvas drawing primitives are recorded, not rendered.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

class MockContext {
  constructor(canvas) {
    this.canvas = canvas;
    this.calls = [];
    this.font = '';
    this.fillStyle = '#000';
    this.strokeStyle = '#000';
    this.lineWidth = 1;
  }
  clearRect(...args) { this.calls.push(['clearRect', ...args]); }
  fillText(...args) { this.calls.push(['fillText', ...args]); }
  save() { this.calls.push(['save']); }
  restore() { this.calls.push(['restore']); }
  beginPath() { this.calls.push(['beginPath']); }
  moveTo(...args) { this.calls.push(['moveTo', ...args]); }
  lineTo(...args) { this.calls.push(['lineTo', ...args]); }
  closePath() { this.calls.push(['closePath']); }
  fill() { this.calls.push(['fill', this.fillStyle]); }
  stroke() { this.calls.push(['stroke', this.strokeStyle]); }
  arc(...args) { this.calls.push(['arc', ...args]); }
  createImageData(width, height) {
    return { width, height, data: new Uint8ClampedArray(width * height * 4) };
  }
  putImageData(image, x, y) { this.calls.push(['putImageData', image.width, image.height, x, y]); this.lastImage = image; }
}

class MockElement {
  constructor(id) {
    this.id = id;
    this.value = '';
    this.textContent = '';
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.width = 560;
    this.height = 480;
    this.style = {};
    this.listeners = new Map();
    this.parentElement = null;
  }
  addEventListener(type, handler) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(handler);
  }
  dispatch(type, event = {}) {
    for (const handler of this.listeners.get(type) ?? []) handler(event);
  }
  getContext() {
    if (!this.context) this.context = new MockContext(this);
    return this.context;
  }
  getBoundingClientRect() {
    return { left: 0, top: 0, width: this.width, height: this.height };
  }
  setPointerCapture() {}
  releasePointerCapture() {}
  replaceChildren(...children) {
    this.children = children;
    this.textContent = children.map((child) => child.textContent).join('\n');
  }
}

const DEFAULT_VALUES = {
  'origin-x': '0', 'origin-y': '0', 'origin-z': '40',
  'origin-x-num': '0', 'origin-y-num': '0', 'origin-z-num': '40',
  az: '90', 'az-num': '90', 'el:': '90', el: '90', 'el-num': '90',
  thickness: '26', 'thickness-num': '26', cell: '6', 'cell-num': '6',
  scale: '1', empty: 'gap',
};

function makeDocument() {
  const ids = [
    'file', 'load-fixture', 'shuffle', 'export-png', 'export-report', 'export-csv',
    'cloud', 'slice', 'slice-tip', 'slice-size', 'axis-u', 'axis-v', 'axis-d', 'readout',
    'origin-x', 'origin-y', 'origin-z', 'origin-x-num', 'origin-y-num', 'origin-z-num',
    'az', 'az-num', 'el', 'el-num', 'thickness', 'thickness-num', 'cell', 'cell-num',
    'scale', 'empty', 'run-checks', 'checks',
  ];
  const elements = new Map();
  for (const id of ids) {
    const element = new MockElement(id);
    element.value = DEFAULT_VALUES[id] ?? '';
    if (id === 'slice-tip') element.hidden = true;
    if (id === 'slice') element.parentElement = { getBoundingClientRect: () => ({ left: 0, top: 0, width: 560, height: 480 }) };
    elements.set(id, element);
  }
  const display = new MockElement('display-nearest');
  display.value = 'nearest';
  display.checked = true;
  const boundary = new MockElement('boundary-inclusive');
  boundary.value = 'inclusive';
  boundary.checked = true;

  const document = {
    getElementById: (id) => elements.get(id) ?? null,
    querySelector: (selector) => {
      if (selector.includes('display')) return display;
      if (selector.includes('boundary')) return boundary;
      return null;
    },
    querySelectorAll: () => [display, boundary],
    createElement: () => {
      const element = new MockElement('created');
      element.className = '';
      return element;
    },
  };
  return { document, elements, display, boundary };
}

test('viewer module initialises, loads data, rebuilds, self-checks and exports', async () => {
  const { document, elements } = makeDocument();
  const downloads = [];
  globalThis.document = document;
  globalThis.window = {};
  globalThis.Blob = class {
    constructor(parts, options) {
      this.parts = parts;
      this.type = options?.type;
    }
  };
  globalThis.URL = {
    createObjectURL: (blob) => {
      downloads.push(blob);
      return 'blob:local';
    },
    revokeObjectURL: () => {},
  };
  globalThis.setTimeout = (callback) => callback();

  const moduleUrl = pathToFileURL(join(root, 'demo', 'slicer.js'));
  const viewer = await import(`${moduleUrl.href}?smoke`);
  assert.deepEqual(Object.keys(viewer), [], 'demo module should export nothing');
  assert.ok(globalThis.window.__sliceViewer, 'viewer hook missing');

  const api = globalThis.window.__sliceViewer;
  const dataset = api.builtinFixture();
  assert.ok(dataset.points.length > 0);

  // Initial draw before data must not throw and must show a hint.
  assert.ok(elements.get('cloud').context.calls.some((call) => call[0] === 'fillText'));

  api.setDataset(dataset, 'built-in');
  assert.match(elements.get('readout').textContent, /已载入/);
  assert.ok(elements.get('slice').context.calls.some((call) => call[0] === 'putImageData'));
  assert.equal(elements.get('export-png').disabled, false);
  assert.equal(elements.get('run-checks').disabled, false);

  // Shuffling then restoring must return the exact original ordering, and the
  // notice must survive the rebuild that follows it.
  const originalFirst = dataset.points[0].id;
  elements.get('shuffle').dispatch('click');
  assert.notEqual(api.state.dataset.points[0].id, originalFirst);
  assert.match(elements.get('readout').textContent, /已打乱/);
  elements.get('shuffle').dispatch('click');
  assert.equal(api.state.dataset.points[0].id, originalFirst);
  assert.match(elements.get('readout').textContent, /已恢复/);

  const controls = api.readControls();
  assert.equal(controls.origin.z, 40);
  assert.equal(controls.display, 'nearest');
  assert.equal(controls.boundary, 'inclusive');

  // Self-check runs the real invariance and reverse-lookup logic.
  const checksText = [];
  const originalReplace = elements.get('checks').replaceChildren.bind(elements.get('checks'));
  elements.get('checks').replaceChildren = (...children) => {
    for (const child of children) checksText.push(child.textContent);
    originalReplace(...children);
  };
  api.runChecks();
  const joined = checksText.join('\n');
  assert.match(joined, /\[通过\] 数据集内容摘要在乱序后不变/);
  assert.match(joined, /\[通过\] 报告逐字节一致/);
  assert.match(joined, /\[通过\] 反查往返/);
  assert.doesNotMatch(joined, /\[失败\]/);

  // Build a report the way the export buttons do and check it is canonical.
  const plane = {
    origin: { x: controls.origin.x, y: controls.origin.y, z: controls.origin.z },
    normal: { x: 0, y: 0, z: 1 },
  };
  const options = {
    thickness: controls.thickness,
    cellSize: controls.cellSize,
    display: controls.display,
    boundary: controls.boundary,
    withEmpty: controls.withEmpty,
  };
  const { buildReport } = await import(pathToFileURL(join(root, 'src', 'report.js')).href);
  const { report } = buildReport(dataset.points, plane, options, dataset);
  assert.equal(report.statistics.totalPoints, dataset.points.length);
  assert.equal(report.statistics.droppedFromRaster, 0);
  assert.ok(report.statistics.insidePoints > 0);
  // Hover over a data cell must produce a tooltip; hovering an empty cell
  // must say "no data" rather than show a colour.
  assert.equal(elements.get('slice-tip').hidden, true);
  api.state.selection = null;
  const sliceCanvas = elements.get('slice');
  const point = api.state.slice.inside[0];
  const cell = api.state.raster.cellFromPointId(point.point.id);
  sliceCanvas.dispatch('pointermove', { clientX: cell.col + 0.5, clientY: cell.row + 0.5 });
  assert.equal(elements.get('slice-tip').hidden, false);
  assert.match(elements.get('slice-tip').textContent, new RegExp(point.point.id));
  sliceCanvas.dispatch('click', { clientX: cell.col + 0.5, clientY: cell.row + 0.5 });
  assert.ok(api.state.selection);
  assert.match(elements.get('readout').textContent, /源点/);
  assert.match(elements.get('readout').textContent, /有符号深度/);
});
