// Headless smoke test for the browser preview. It stubs just enough DOM and
// Canvas 2D surface to import `demo/physics/main.js`, drive the transport and
// replay controls, and assert the rendered readouts move with the simulation.
//
// Run `npm run build:demo` first; the preview imports the compiled modules in
// `demo/physics/generated/`.

import { strict as assert } from 'node:assert';
import { pathToFileURL } from 'node:url';

class StubContext {
  constructor(canvas) {
    this.canvas = canvas;
    this.ops = [];
    this.fillStyle = '#000';
    this.strokeStyle = '#000';
    this.lineWidth = 1;
    this.font = '';
    this.textBaseline = '';
  }
  clearRect(...args) { this.ops.push(['clearRect', ...args]); }
  fillRect(...args) { this.ops.push(['fillRect', ...args]); }
  strokeRect(...args) { this.ops.push(['strokeRect', ...args]); }
  beginPath() { this.ops.push(['beginPath']); }
  moveTo(...args) { this.ops.push(['moveTo', ...args]); }
  lineTo(...args) { this.ops.push(['lineTo', ...args]); }
  arc(...args) { this.ops.push(['arc', ...args]); }
  fill() { this.ops.push(['fill']); }
  stroke() { this.ops.push(['stroke']); }
  fillText(...args) { this.ops.push(['fillText', ...args]); }
  setLineDash(...args) { this.ops.push(['setLineDash', ...args]); }
}

class StubInput {}
Object.defineProperty(StubInput.prototype, Symbol.hasInstance, {
  value: (instance) => instance?.__isInput === true,
});

class StubElement {
  constructor(tagName = 'div') {
    this.tagName = tagName;
    this.children = [];
    this.attributes = new Map();
    this.dataset = {};
    this.className = '';
    this.textContent = '';
    this.type = '';
    this.value = '';
    this.max = '';
    this.min = '0';
    this.disabled = false;
    this.listeners = new Map();
    this.classList = {
      toggle: (name, on) => {
        const set = new Set(this.className.split(' ').filter(Boolean));
        if (on) set.add(name); else set.delete(name);
        this.className = [...set].join(' ');
      },
    };
  }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
    if (name === 'aria-pressed') this.ariaPressed = String(value);
  }
  getAttribute(name) { return this.attributes.get(name); }
  addEventListener(type, handler) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(handler);
  }
  dispatch(type, event = {}) {
    for (const handler of this.listeners.get(type) ?? []) handler({ target: this, preventDefault() {}, ...event });
  }
  replaceChildren(...nodes) { this.children = [...nodes]; }
  append(...nodes) { this.children.push(...nodes); }
  querySelectorAll(selector) {
    const matches = [];
    const walk = (node) => {
      if (selector === 'tr' && node.tagName === 'tr') matches.push(node);
      else if (selector === 'button' && node.tagName === 'button') matches.push(node);
      for (const child of node.children) walk(child);
    };
    for (const child of this.children) walk(child);
    return matches;
  }
}

class StubCanvas extends StubElement {
  constructor() {
    super('canvas');
    this.width = 960;
    this.height = 560;
    this.context = new StubContext(this);
  }
  getContext() { return this.context; }
}

const elements = new Map();
const make = (tag = 'div') => new StubElement(tag);
const canvas = new StubCanvas();
elements.set('#scene', canvas);
for (const id of [
  '#scenario-buttons', '#scenario-note', '#dt-label', '#scrub', '#step-label', '#play',
  '#prev', '#next', '#rewind', '#advance', '#read-pos', '#read-vel', '#read-ground',
  '#read-contact', '#read-input', '#event-body', '#replay-index', '#replay',
  '#replay-status', '#platform-body',
]) {
  const tag = ['#scrub', '#replay-index'].includes(id) ? 'input' : 'div';
  const element = make(tag);
  if (tag === 'input') element.__isInput = true;
  elements.set(id, element);
}
elements.get('#scrub').type = 'range';
elements.get('#replay-index').type = 'number';

const documentStub = {
  querySelector: (selector) => elements.get(selector) ?? null,
  createElement: (tag) => {
    const element = new StubElement(tag);
    if (tag === 'input') element.__isInput = true;
    return element;
  },
  addEventListener() {},
};

const frameCallbacks = [];
globalThis.document = documentStub;
globalThis.HTMLInputElement = StubInput;
globalThis.performance = { now: () => 0 };
globalThis.requestAnimationFrame = (callback) => {
  frameCallbacks.push(callback);
  return frameCallbacks.length;
};
globalThis.cancelAnimationFrame = () => {};
globalThis.Blob = class Blob {};
globalThis.URL.createObjectURL = () => 'blob:stub';

const moduleUrl = new URL('../demo/physics/main.js', import.meta.url);
await import(moduleUrl.href);

// The module loads the first scenario eagerly.
const scrub = elements.get('#scrub');
const stepLabel = elements.get('#step-label');
assert.equal(scrub.max, '150', 'scrub range should cover the first scenario');
assert.match(stepLabel.textContent, /step 0 \/ 150/);

const next = elements.get('#next');
next.dispatch('click');
assert.match(stepLabel.textContent, /step 1 \/ 150/, 'next should advance one fixed step');

const readPos = elements.get('#read-pos');
const before = readPos.textContent;
elements.get('#advance').dispatch('click');
assert.equal(stepLabel.textContent.includes('step 11 / 150'), true, 'advance should move ten steps');

scrub.value = '59';
scrub.dispatch('input');
const ground = elements.get('#read-ground').textContent;
assert.equal(ground, 'lift', 'step 59 of the first scenario should be carried by the lift');
assert.notEqual(readPos.textContent, before, 'position readout should update with the cursor');

const eventRows = elements.get('#event-body').querySelectorAll('tr');
assert.equal(eventRows.length, 3, 'first scenario should list three events');
assert.ok(elements.get('#platform-body').querySelectorAll('tr').length >= 3, 'platform table should be populated');

const replayIndex = elements.get('#replay-index');
replayIndex.value = '21';
elements.get('#replay').dispatch('click');
assert.match(elements.get('#replay-status').textContent, /一致/, 'replay should match the recorded suffix');

const secondScenario = elements.get('#scenario-buttons').querySelectorAll('button')[1];
secondScenario.dispatch('click');
assert.match(stepLabel.textContent, /step 0 \/ 120/, 'switching scenarios resets the cursor');
assert.equal(elements.get('#event-body').querySelectorAll('tr').length, 2);

assert.ok(canvas.context.ops.some(([name]) => name === 'fillRect'), 'preview should draw rectangles');
console.log('demo smoke: ok');
