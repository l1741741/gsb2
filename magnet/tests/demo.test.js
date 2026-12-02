// Headless smoke test for the browser demo. A minimal Canvas 2D context and
// DOM stub let demo/main.js run under Node, proving the render path, input
// handling, undo, restart and replay wiring all execute without throwing.
// It does not replace opening the page in a real browser.

import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

function makeContext() {
  const calls = [];
  const noop = () => {};
  return {
    calls,
    canvas: { width: 0, height: 0 },
    clearRect: (...a) => calls.push(['clearRect', ...a]),
    fillRect: (...a) => calls.push(['fillRect', ...a]),
    strokeRect: (...a) => calls.push(['strokeRect', ...a]),
    beginPath: noop,
    arc: noop,
    fill: noop,
    stroke: noop,
    moveTo: noop,
    lineTo: noop,
    closePath: noop,
    arcTo: noop,
    save: noop,
    restore: noop,
    translate: noop,
    rotate: noop,
    scale: noop,
    setLineDash: noop,
    fillText: (...a) => calls.push(['fillText', ...a]),
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    font: '',
    textAlign: '',
    textBaseline: '',
  };
}

function makeElement(tag) {
  const listeners = new Map();
  return {
    tag,
    children: [],
    style: {},
    dataset: {},
    textContent: '',
    innerHTML: '',
    value: '',
    append(child) {
      this.children.push(child);
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatch(type, event = {}) {
      for (const fn of listeners.get(type) ?? []) fn(event);
    },
  };
}

test('demo main.js renders and handles a full input lifecycle headlessly', async () => {
  const context = makeContext();
  const board = makeElement('canvas');
  const elements = new Map();
  const register = (selector, el) => {
    elements.set(selector, el);
    return el;
  };
  register('#board', board);
  register('#level-select', makeElement('select'));
  register('#status', makeElement('div'));
  register('#turn', makeElement('span'));
  register('#history-count', makeElement('span'));
  register('#pole-text', makeElement('span'));
  register('#pole-dot', makeElement('span'));
  register('#toggle', makeElement('button'));
  register('#undo', makeElement('button'));
  register('#restart', makeElement('button'));
  register('#replay', makeElement('button'));

  const dirButtons = ['up', 'down', 'left', 'right'].map((dir) => {
    const el = makeElement('button');
    el.dataset.dir = dir;
    return el;
  });

  const keyListeners = new Map();
  globalThis.document = {
    querySelector: (selector) => {
      if (selector === '[data-dir]') return dirButtons;
      return elements.get(selector);
    },
    querySelectorAll: (selector) =>
      selector === '[data-dir]' ? dirButtons : [],
    createElement: (tag) => makeElement(tag),
  };
  globalThis.window = {
    addEventListener(type, fn) {
      if (!keyListeners.has(type)) keyListeners.set(type, []);
      keyListeners.get(type).push(fn);
    },
  };
  const boardCtx = { ...context, getContext: () => context };
  board.getContext = () => context;
  void boardCtx;

  const mainUrl = pathToFileURL(
    path.resolve('demo/main.js'),
  ).href;
  await import(mainUrl);

  // Initial render painted something and set the pole label.
  assert.ok(context.calls.some((c) => c[0] === 'fillRect'));
  assert.match(elements.get('#pole-text').textContent, /当前极性 [NS]/);

  // A toggle action increments the turn counter.
  const turnBefore = Number(elements.get('#turn').textContent);
  elements.get('#toggle').dispatch('click');
  assert.equal(Number(elements.get('#turn').textContent), turnBefore + 1);
  assert.match(elements.get('#pole-text').textContent, /当前极性 S/);

  // Keyboard movement through the arrow handler.
  const keyHandler = keyListeners.get('keydown')[0];
  keyHandler({ key: 'ArrowLeft', preventDefault() {} });
  assert.ok(Number(elements.get('#history-count').textContent) >= 2);

  // Undo and restart work through the DOM buttons.
  elements.get('#undo').dispatch('click');
  elements.get('#restart').dispatch('click');
  assert.equal(Number(elements.get('#turn').textContent), 0);

  // Replay runs asynchronously on real timers; poll until its banner lands.
  elements.get('#replay').dispatch('click');
  const deadline = Date.now() + 5000;
  while (!elements.get('#status').innerHTML.includes('回放结束')) {
    if (Date.now() > deadline) throw new Error('replay did not finish in time');
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  assert.ok(elements.get('#status').innerHTML.includes('回放结束'));
  assert.ok(Number(elements.get('#turn').textContent) > 0);

  delete globalThis.document;
  delete globalThis.window;
});
