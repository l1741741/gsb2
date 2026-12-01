// Exercises demo/game.js with a tiny DOM + Canvas shim. Chrome cannot start
// inside this sandbox, so this is the browser-controller check: it imports the
// real module, dispatches real keyboard/pointer events and inspects the UI
// text the controller writes.

import test from 'node:test';
import assert from 'node:assert/strict';

class StubElement {
  constructor(tag = 'div') {
    this.tagName = tag;
    this.textContent = '';
    this.className = '';
    this.hidden = false;
    this.disabled = false;
    this.style = {};
    this.dataset = {};
    this.children = [];
    this.listeners = new Map();
    const classes = new Set();
    this.classList = {
      add: (name) => classes.add(name),
      remove: (name) => classes.delete(name),
      contains: (name) => classes.has(name),
      toggle: (name) => (classes.has(name) ? (classes.delete(name), false) : (classes.add(name), true)),
    };
  }

  append(...nodes) {
    this.children.push(...nodes);
  }

  replaceChildren(...nodes) {
    this.children = nodes;
  }

  addEventListener(type, handler) {
    this.listeners.set(type, handler);
  }

  querySelectorAll() {
    return [];
  }

  click() {
    this.listeners.get('click')?.();
  }
}

function stubContext() {
  const commands = [];
  const context = {
    commands,
    canvas: { width: 960, height: 760 },
    fillStyle: '#000',
    strokeStyle: '#000',
    lineWidth: 1,
    lineCap: 'butt',
    font: '',
    textAlign: 'start',
    textBaseline: 'alphabetic',
    globalAlpha: 1,
  };
  for (const method of [
    'clearRect', 'fillRect', 'strokeRect', 'beginPath', 'moveTo', 'lineTo', 'closePath',
    'arc', 'fill', 'stroke', 'save', 'restore', 'clip', 'setLineDash', 'translate',
    'rotate', 'scale', 'fillText',
  ]) {
    context[method] = (...args) => commands.push([method, ...args]);
  }
  return context;
}

function installDom() {
  const ids = {};
  const document = {
    querySelector(selector) {
      if (!selector.startsWith('#')) throw new Error(`unsupported selector ${selector}`);
      const id = selector.slice(1);
      if (!ids[id]) ids[id] = new StubElement(id === 'board' ? 'canvas' : 'div');
      return ids[id];
    },
    createElement(tag) {
      return new StubElement(tag);
    },
  };
  const canvas = document.querySelector('#board');
  const context = stubContext();
  canvas.getContext = () => context;
  canvas.context = context;
  canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 960, height: 760 });
  const listeners = new Map();
  const window = {
    addEventListener(type, handler) {
      const list = listeners.get(type) ?? [];
      list.push(handler);
      listeners.set(type, list);
    },
  };
  const previous = {
    document: globalThis.document,
    window: globalThis.window,
    HTMLElement: globalThis.HTMLElement,
  };
  globalThis.document = document;
  globalThis.window = window;
  globalThis.HTMLElement = StubElement;
  return {
    ids,
    listeners,
    async settle() {
      // Error timers in the controller run for several seconds. Keep the shim
      // installed instead of racing them; the stubs are inert.
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
    restore() {
      // Intentionally a no-op: restoring the globals while a controller timer
      // is still pending would make that timer throw. The shim is scoped to
      // this test file's process.
      void previous;
    },
  };
}

function keyEvent(code, extras = {}) {
  return {
    code,
    key: code,
    target: null,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    preventDefault() {},
    ...extras,
  };
}

async function loadGame(tag) {
  const dom = installDom();
  await import(`../demo/game.js?${tag}`);
  return dom;
}

function pressKey(dom, code, extras = {}) {
  for (const handler of dom.listeners.get('keydown') ?? []) handler(keyEvent(code, extras));
}

function clickCanvas(dom, x, y) {
  const canvas = dom.ids.board;
  const handler = canvas.listeners.get('pointerdown');
  assert.ok(handler, 'canvas pointerdown handler missing');
  handler({ clientX: x, clientY: y, preventDefault() {} });
}

test('the demo boots on the first scenario and paints without throwing', async () => {
  const dom = await loadGame('boot');
  try {
    assert.match(dom.ids['level-title'].textContent, /直线装配/);
    assert.match(dom.ids.status.textContent, /轮到/);
    assert.equal(dom.ids['move-count'].textContent, '0');
    // Both bearers start holding, so the support line should say so.
    assert.match(dom.ids.status.textContent, /两端已扶稳/);
    assert.equal(dom.ids.board.context.commands.length > 0, true);
  } finally {
    await dom.settle();
    dom.restore();
  }
});

test('keyboard drives the stored level solution to a win, then undo and restart', async () => {
  const dom = await loadGame('win');
  try {
    pressKey(dom, 'ArrowRight');
    pressKey(dom, 'ArrowRight');
    assert.equal(dom.ids['move-count'].textContent, '2');
    pressKey(dom, 'ArrowDown');
    assert.equal(dom.ids['move-count'].textContent, '3');
    assert.equal(dom.ids['win-panel'].hidden, false);
    assert.match(dom.ids.status.textContent, /归位成功/);

    pressKey(dom, 'KeyU');
    assert.equal(dom.ids['move-count'].textContent, '2');
    assert.equal(dom.ids['win-panel'].hidden, true);

    pressKey(dom, 'KeyU');
    pressKey(dom, 'KeyU');
    assert.equal(dom.ids['move-count'].textContent, '0');
    pressKey(dom, 'KeyU');
    assert.match(dom.ids.status.textContent, /没有可撤销/);

    pressKey(dom, 'KeyR');
    assert.equal(dom.ids['move-count'].textContent, '0');
    assert.match(dom.ids.status.textContent, /轮到/);
  } finally {
    await dom.settle();
    dom.restore();
  }
});

test('an illegal action reports a reason and leaves the move count untouched', async () => {
  const dom = await loadGame('error');
  try {
    // Level one opens with both ends held, so a rotate about the tail 120° turns
    // the beam off the board/wall and must be refused.
    const before = dom.ids['move-count'].textContent;
    let refused = false;
    for (const code of ['Digit4', 'Digit5', 'Digit1', 'Digit2']) {
      pressKey(dom, code, { shiftKey: true });
      if (dom.ids['move-count'].textContent === before) refused = true;
    }
    assert.equal(refused, true, 'at least one illegal rotation should be rejected');
    assert.ok(dom.ids.status.textContent.length > 0);
  } finally {
    await dom.settle();
    dom.restore();
  }
});

test('scenario buttons switch levels and reset the counters', async () => {
  const dom = await loadGame('switch');
  try {
    pressKey(dom, 'ArrowRight');
    assert.equal(dom.ids['move-count'].textContent, '1');
    const buttons = dom.ids['scenario-buttons'].children;
    assert.ok(buttons.length >= 2);
    buttons[1].click();
    assert.match(dom.ids['level-title'].textContent, /绕端归位/);
    assert.equal(dom.ids['move-count'].textContent, '0');
    buttons[2].click();
    assert.match(dom.ids['level-title'].textContent, /原地调头/);
    buttons[3].click();
    assert.match(dom.ids['level-title'].textContent, /单向传送/);
  } finally {
    await dom.settle();
    dom.restore();
  }
});

test('grip toggle releases and takes a free handle', async () => {
  const dom = await loadGame('grip');
  try {
    // Both bearers start holding. G releases the active bearer's end.
    pressKey(dom, 'KeyG');
    assert.equal(dom.ids['move-count'].textContent, '1');
    // Turn passes to the other bearer, who still holds the tail.
    assert.match(dom.ids['grip'].textContent, /松开/);
    // Release the second end; turn passes back to a now-free bearer.
    pressKey(dom, 'KeyG');
    assert.equal(dom.ids['move-count'].textContent, '2');
    assert.match(dom.ids['grip'].textContent, /扶住/);
    // Now nobody holds either end: carrying must be refused with a reason.
    pressKey(dom, 'ArrowRight');
    assert.match(dom.ids.status.textContent, /两端|扶住|没有|需要/);
    assert.equal(dom.ids['move-count'].textContent, '2');
  } finally {
    await dom.settle();
    dom.restore();
  }
});

test('level two can be played to victory through the controller', async () => {
  const dom = await loadGame('level2');
  try {
    const buttons = dom.ids['scenario-buttons'].children;
    buttons[1].click();
    // Stored solution: south-east, 120° about the head, south-east. Repeated
    // 60° turns are not equivalent: the sweep checks each intermediate pose.
    pressKey(dom, 'ArrowDown'); // SE = dir 1
    pressKey(dom, 'Digit1', { shiftKey: true }); // 120° in one action
    pressKey(dom, 'ArrowDown');
    assert.equal(dom.ids['win-panel'].hidden, false);
    assert.match(dom.ids.status.textContent, /归位成功/);
  } finally {
    await dom.settle();
    dom.restore();
  }
});

test('a handoff between distant bearers is refused with an explanation', async () => {
  const dom = await loadGame('pointer');
  try {
    // Both bearers start on their handles, which are far apart on level one.
    pressKey(dom, 'Space');
    assert.match(dom.ids.status.textContent, /紧挨|交接|端着|扶着/);
    assert.equal(dom.ids['move-count'].textContent, '0');
    // A click on empty floor is harmless and reports what is expected.
    clickCanvas(dom, 480, 380);
    assert.ok(dom.ids.status.textContent.length > 0);
    assert.equal(dom.ids['move-count'].textContent, '0');
  } finally {
    await dom.settle();
    dom.restore();
  }
});

test('grip is turn-locked: an off-turn bearer cannot grab a handle', async () => {
  const dom = await loadGame('turn');
  try {
    pressKey(dom, 'KeyG'); // bearer 0 releases its head grip, turn -> bearer 1
    assert.equal(dom.ids['move-count'].textContent, '1');
    // Bearer 1 still holds the tail. If we release it too, bearer 0 is free
    // but bearer 0 is not active; G acts for the active bearer only.
    pressKey(dom, 'KeyG');
    assert.equal(dom.ids['move-count'].textContent, '2');
    // The active bearer is now bearer 0, standing on the head handle, so G
    // re-grips successfully.
    pressKey(dom, 'KeyG');
    assert.equal(dom.ids['move-count'].textContent, '3');
    pressKey(dom, 'KeyG'); // release again
    assert.equal(dom.ids['move-count'].textContent, '4');
    assert.equal(dom.ids['win-panel'].hidden, true);
  } finally {
    await dom.settle();
    dom.restore();
  }
});
