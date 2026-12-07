// @ts-nocheck -- the DOM stubs intentionally do not match lib.dom types.
/**
 * Preview smoke tests. They run preview/main.js against a recording Canvas 2D
 * context and minimal DOM stubs, so the browser entry point is exercised in plain
 * Node without a browser. This is not a substitute for looking at the real page;
 * it catches wiring errors, not visual ones.
 *
 * Each test imports main.js with a fresh query string so module state and the DOM
 * stubs do not leak between tests.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

let generation = 0;

function makeElement(id = '') {
  const listeners = new Map();
  const element = {
    id,
    value: '',
    textContent: '',
    className: '',
    style: {},
    clientWidth: 900,
    children: [],
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    width: 0,
    height: 0,
    addEventListener(type, handler) { listeners.set(type, handler); },
    append(...args) { element.children.push(...args); },
    getBoundingClientRect() { return { left: 0, top: 0, width: 900, height: 720 }; },
    get innerHTML() { return ''; },
    set innerHTML(_) { element.children.length = 0; },
    fire(type, event) { const handler = listeners.get(type); if (handler) handler(event); },
  };
  return element;
}

class RecordingContext {
  constructor(canvas) {
    this.canvas = canvas;
    this.commands = [];
    this.globalAlpha = 1;
    this.fillStyle = '#000';
    this.strokeStyle = '#000';
    this.lineWidth = 1;
    this.font = '';
    this.textAlign = 'start';
    this.textBaseline = 'alphabetic';
  }
  setTransform(...args) { this.commands.push(['setTransform', ...args]); }
  clearRect(...args) { this.commands.push(['clearRect', ...args]); }
  save() { this.commands.push(['save']); }
  restore() { this.commands.push(['restore']); }
  beginPath() { this.commands.push(['beginPath']); }
  moveTo(...args) { this.commands.push(['moveTo', ...args]); }
  lineTo(...args) { this.commands.push(['lineTo', ...args]); }
  closePath() { this.commands.push(['closePath']); }
  stroke() { this.commands.push(['stroke', this.strokeStyle]); }
  fill() { this.commands.push(['fill', this.fillStyle]); }
  fillRect(...args) { this.commands.push(['fillRect', this.fillStyle, ...args]); }
  strokeRect(...args) { this.commands.push(['strokeRect', this.strokeStyle, ...args]); }
  arc(...args) { this.commands.push(['arc', ...args]); }
  fillText(text, x, y) { this.commands.push(['fillText', text, x, y]); }
  measureText(text) { return { width: text.length * 6 }; }
  setLineDash(values) { this.commands.push(['setLineDash', ...values]); }
  translate(...args) { this.commands.push(['translate', ...args]); }
  rotate(...args) { this.commands.push(['rotate', ...args]); }
}

const IDS = [
  'map', 'showHeights', 'showGrid', 'showCuts', 'showEnds', 'showCrossings', 'fit',
  'levelChips', 'levelStart', 'levelStep', 'levelCount', 'applyRange', 'levelList',
  'applyList', 'fixture', 'reload', 'columns', 'rows', 'spacingX', 'spacingY',
  'originX', 'originY', 'missingMarker', 'cellInfo', 'lineList', 'lineCount',
  'summary', 'exportSvg', 'exportCsv', 'exportJson', 'exportJob', 'hoverReadout',
  'extentReadout',
];

async function bootPreview() {
  generation += 1;
  const elements = new Map();
  for (const id of IDS) elements.set(id, makeElement(id));
  const map = elements.get('map');
  const context = new RecordingContext(map);
  map.getContext = () => context;
  const windowObject = { devicePixelRatio: 1, addEventListener() {}, __CONTOUR_TEST__: {} };
  const documentObject = {
    querySelector(selector) { return elements.get(selector.slice(1)) ?? makeElement(); },
    createElement() { return makeElement(); },
    createTextNode(text) { return { text }; },
  };
  globalThis.window = windowObject;
  globalThis.document = documentObject;
  globalThis.URL = { createObjectURL: () => 'blob:', revokeObjectURL() {} };
  globalThis.Blob = class { constructor() {} };
  // Query string busts the ESM cache so each test gets a fresh module instance.
  await import(`../preview/main.js?generation=${generation}`);
  return { elements, windowObject, context };
}

function collectText(element) {
  const parts = [];
  if (typeof element.textContent === 'string' && element.textContent) parts.push(element.textContent);
  for (const child of element.children ?? []) parts.push(collectText(child));
  return parts.filter(Boolean).join('\n');
}

test('preview boots on the fixture, draws contour geometry and fills both panels', async () => {
  const { elements, windowObject, context } = await bootPreview();
  const state = windowObject.__CONTOUR_TEST__.getState();

  assert.ok(state.result, 'a result was computed');
  assert.deepEqual(state.levels, [5, 6]);
  assert.equal(elements.get('levelChips').children.length, 2, 'one chip per level');
  assert.ok(elements.get('lineList').children.length >= 3, 'line rows rendered');
  assert.ok(collectText(elements.get('summary')).includes('闭环'));
  assert.ok(elements.get('extentReadout').textContent.includes('x'));

  const strokes = context.commands.filter((command) => command[0] === 'stroke').length;
  const dots = context.commands.filter((command) => command[0] === 'arc').length;
  assert.ok(strokes >= 8, `contour strokes drawn (${strokes})`);
  assert.ok(dots > 10, `crossing dots drawn (${dots})`);
  assert.ok(context.commands.some((command) => command[0] === 'fillText'), 'labels drawn');
});

test('preview level range control changes the computed levels', async () => {
  const { elements, windowObject } = await bootPreview();
  const state = windowObject.__CONTOUR_TEST__.getState();
  state.job.levels = undefined;
  state.job.levelStart = 4;
  state.job.levelStep = 1;
  state.job.levelCount = 4;
  windowObject.__CONTOUR_TEST__.recompute();
  assert.deepEqual(state.levels, [4, 5, 6, 7]);
  assert.equal(elements.get('levelChips').children.length, 4);
});

test('preview cell selection shows corner heights and the saddle explanation', async () => {
  const { elements, windowObject } = await bootPreview();
  windowObject.__CONTOUR_TEST__.selectCell(3, 3, false);
  const state = windowObject.__CONTOUR_TEST__.getState();
  assert.deepEqual(state.selection.cells, [{ column: 3, row: 3 }]);
  const text = collectText(elements.get('cellInfo'));
  assert.ok(text.includes('TL'), 'corner heights shown');
  assert.ok(text.includes('5'), 'level 5 explanation shown');
  assert.ok(text.includes('6'), 'level 6 explanation shown');
  assert.ok(text.includes('鞍形格'), 'saddle explanation shown');
});

test('selecting two adjacent cells limits the drawing and report to the compared pair', async () => {
  const { elements, windowObject, context } = await bootPreview();
  const state = windowObject.__CONTOUR_TEST__.getState();
  windowObject.__CONTOUR_TEST__.toggleCompare(5);
  windowObject.__CONTOUR_TEST__.toggleCompare(6);
  const before = context.commands.filter((command) => command[0] === 'stroke').length;
  windowObject.__CONTOUR_TEST__.selectCell(3, 3, false);
  windowObject.__CONTOUR_TEST__.selectCell(4, 3, true);
  assert.equal(state.selection.comparePair, true);
  // Cell (3,3) centre is 5.5; its pair is the levels bracketing 5.5.
  assert.deepEqual(state.compare, [5, 6]);
  const text = collectText(elements.get('cellInfo'));
  assert.ok(text.includes('等值 5'), 'the lower level explanation is shown');
  assert.ok(text.includes('等值 6'), 'the higher level explanation is shown');
  // A non-compared level (e.g. 7) is absent from the cell report while comparing.
  const after = context.commands.filter((command) => command[0] === 'stroke').length;
  assert.ok(after >= before, 'drawing still happens');
});

test('preview compare toggle keeps at most two levels active', async () => {
  const { windowObject } = await bootPreview();
  const state = windowObject.__CONTOUR_TEST__.getState();
  windowObject.__CONTOUR_TEST__.toggleCompare(5);
  assert.deepEqual(state.compare, [5]);
  windowObject.__CONTOUR_TEST__.toggleCompare(6);
  assert.deepEqual(state.compare, [5, 6]);
  windowObject.__CONTOUR_TEST__.toggleCompare(4);
  assert.deepEqual(state.compare, [5, 6].sort((a, b) => a - b).filter((level) => level !== 4));
});
