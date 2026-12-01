// Minimal DOM harness for exercising demo/wireframe-main.js under Node.
//
// The sandbox cannot launch a browser, so instead of a pixel test this checks
// the wiring: every control updates state, the canvas receives exactly the
// laid-out segments, the SVG tab shows the same lines, and the self-check
// panel is populated. The math itself is covered by wireframe.test.js.

class ClassList {
  constructor() { this.values = new Set(); }
  add(value) { this.values.add(value); }
  remove(value) { this.values.delete(value); }
  contains(value) { return this.values.has(value); }
}

class StubContext {
  constructor(canvas) {
    this.canvas = canvas;
    this.commands = [];
    this._stack = [];
    this.lineCap = 'butt';
    this.strokeStyle = '#000';
    this.lineWidth = 1;
    this.fillStyle = '#000';
  }
  save() { this.commands.push(['save']); this._stack.push(true); }
  restore() { this.commands.push(['restore']); this._stack.pop(); }
  setTransform(...args) { this.commands.push(['setTransform', ...args]); }
  clearRect(...args) { this.commands.push(['clearRect', ...args]); }
  fillRect(...args) { this.commands.push(['fillRect', ...args]); }
  beginPath() { this.commands.push(['beginPath']); }
  moveTo(x, y) { this.commands.push(['moveTo', x, y]); }
  lineTo(x, y) { this.commands.push(['lineTo', x, y]); }
  stroke() { this.commands.push(['stroke', this.strokeStyle, this.lineWidth]); }
  setLineDash(dash) { this.commands.push(['setLineDash', dash]); }
  segments() {
    const out = [];
    let last = null;
    for (const command of this.commands) {
      if (command[0] === 'moveTo') last = { x: command[1], y: command[2] };
      if (command[0] === 'lineTo' && last) {
        out.push({ start: { ...last }, end: { x: command[1], y: command[2] } });
        last = null;
      }
    }
    return out;
  }
}

class StubElement {
  constructor(tagName, document) {
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = document;
    this.children = [];
    this.listeners = new Map();
    this.classList = new ClassList();
    this.style = {};
    this.dataset = {};
    this.attributes = new Map();
    this.hidden = false;
    this.textContent = '';
    this.value = '';
    this.checked = false;
    this.width = 320;
    this.height = 240;
    this.tabIndex = 0;
    this._innerHTML = '';
    this._rect = { width: 900, height: 620, left: 0, top: 0 };
    this.clientWidth = 900;
    this.clientHeight = 620;
    this.id = '';
  }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name); }
  addEventListener(type, handler) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(handler);
  }
  dispatch(type, event = {}) {
    const handler = this.listeners.get(type);
    if (!handler) return;
    for (const fn of handler) fn({ target: this, preventDefault() {}, ...event });
  }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = [...nodes]; }
  getContext() {
    if (!this._context) this._context = new StubContext(this);
    return this._context;
  }
  getBoundingClientRect() { return this._rect; }
  setPointerCapture() {}
  hasPointerCapture() { return false; }
  releasePointerCapture() {}
  click() { this.dispatch('click'); }
  get innerHTML() { return this._innerHTML; }
  set innerHTML(value) { this._innerHTML = String(value); }
  querySelectorAll(selector) { return this.ownerDocument.querySelectorAll(selector); }
  querySelector(selector) { return this.ownerDocument.querySelector(selector); }
}

class StubDocument {
  constructor() {
    this.elements = new Map();
    this.views = [];
  }
  register(id, element) {
    element.id = id;
    this.elements.set(`#${id}`, element);
    return element;
  }
  registerView(name, element) {
    element.dataset.view = name;
    this.views.push(element);
    return element;
  }
  querySelector(selector) {
    return this.elements.get(selector) ?? null;
  }
  querySelectorAll(selector) {
    if (selector === '[data-view]') return this.views;
    return [];
  }
  createElement(tagName) { return new StubElement(tagName, this); }
}

const HTML_IDS = [
  'model', 'file', 'model-info', 'azimuth', 'azimuth-value', 'elevation', 'elevation-value',
  'crease', 'crease-value', 'camera-info', 'show-hidden', 'show-triangulation',
  'layer-silhouette', 'layer-crease', 'layer-triangulation', 'export', 'copy',
  'run-check', 'check-badge', 'check-list', 'tab-preview', 'tab-svg', 'stats', 'status',
  'viewport', 'scene', 'svg-view', 'hint', 'error',
];

export function installDemoDom() {
  const document = new StubDocument();
  for (const id of HTML_IDS) {
    const tag = id === 'scene' ? 'canvas' : id === 'model' ? 'select' : id === 'file' ? 'input' : 'div';
    document.register(id, new StubElement(tag, document));
  }
  for (const view of ['front', 'top', 'iso', 'side']) {
    document.registerView(view, new StubElement('button', document));
  }

  const modelSelect = document.querySelector('#model');
  modelSelect.value = 'step';
  const checkbox = (id) => document.querySelector(`#${id}`);
  checkbox('show-hidden').checked = true;
  checkbox('show-triangulation').checked = false;
  checkbox('layer-silhouette').checked = true;
  checkbox('layer-crease').checked = true;
  checkbox('layer-triangulation').checked = true;
  document.querySelector('#azimuth').value = '35';
  document.querySelector('#elevation').value = '25';
  document.querySelector('#crease').value = '20';

  const ResizeObserver = class {
    constructor(callback) { this.callback = callback; }
    observe() { this.callback([]); }
    disconnect() {}
  };

  const window = {
    devicePixelRatio: 2,
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
  };

  const globals = {
    document,
    window,
    ResizeObserver,
    navigator: { clipboard: { writeText: async () => {} } },
    URL: { createObjectURL: () => 'blob:stub', revokeObjectURL: () => {} },
    Blob: class { constructor(parts) { this.parts = parts; } },
    setTimeout: (fn) => { fn(); return 0; },
    requestAnimationFrame: (fn) => { fn(); return 0; },
  };
  const saved = {};
  for (const [key, value] of Object.entries(globals)) {
    saved[key] = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  return {
    document,
    canvas: document.querySelector('#scene'),
    restore() {
      for (const [key, descriptor] of Object.entries(saved)) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete globalThis[key];
      }
    },
  };
}
