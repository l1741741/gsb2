// Boots demo/main.js against a minimal DOM stub built from demo/index.html.
// This is not a browser, but it catches the failures a static checker cannot:
// missing DOM ids, top-level exceptions, broken export/import wiring, and the
// artwork pipeline's shape mismatches. Real compositing is covered separately
// by the software-raster pixel tests.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const demoDir = join(here, '..', 'demo');
const html = readFileSync(join(demoDir, 'index.html'), 'utf8');

class StubClassList {
  constructor() { this.values = new Set(); }
  add(value) { this.values.add(value); }
  remove(value) { this.values.delete(value); }
  contains(value) { return this.values.has(value); }
}

class StubCanvasContext {
  constructor(canvas) {
    this.canvas = canvas;
    this.commands = [];
    this.fillStyle = '#000';
    this.strokeStyle = '#000';
    this.lineWidth = 1;
    this.font = '12px sans-serif';
    this.textAlign = 'left';
    this.globalAlpha = 1;
    this._stack = [];
    this._dash = [];
  }
  save() { this._stack.push({ ...this }); }
  restore() { const s = this._stack.pop(); if (s) Object.assign(this, s); }
  translate() {} rotate() {} scale() {}
  clearRect(...a) { this.commands.push(['clearRect', ...a]); }
  fillRect(...a) { this.commands.push(['fillRect', ...a]); }
  strokeRect(...a) { this.commands.push(['strokeRect', ...a]); }
  beginPath() {} moveTo() {} lineTo() {} closePath() {} arc() {}
  fill() {} stroke() {} clip() {} transform() {}
  drawImage(...a) { this.commands.push(['drawImage', ...a]); }
  setLineDash(a) { this._dash = a; }
  fillText(...a) { this.commands.push(['fillText', ...a]); }
  createLinearGradient() { return { addColorStop() {} }; }
  getImageData(x, y, w, h) {
    return { data: new Uint8ClampedArray(w * h * 4) };
  }
}

class StubCanvas {
  constructor() { this.width = 300; this.height = 150; }
  getContext() { this.context = this.context ?? new StubCanvasContext(this); return this.context; }
  toDataURL() { return 'data:image/png;base64,AAAA'; }
  toBlob(callback) { callback(new Blob(['x'], { type: 'image/png' })); }
  get clientWidth() { return 900; }
  get clientHeight() { return 700; }
}

class StubElement {
  constructor(tag = 'div') {
    this.tagName = tag.toUpperCase();
    this.dataset = {};
    this.style = {};
    this.children = [];
    this.classList = new StubClassList();
    this.value = '';
    this.textContent = '';
    this.eventListeners = new Map();
    this.files = [];
    this.width = 640;
    this.height = 300;
  }
  addEventListener(type, handler) {
    if (!this.eventListeners.has(type)) this.eventListeners.set(type, []);
    this.eventListeners.get(type).push(handler);
  }
  dispatch(type, event = {}) {
    for (const handler of this.eventListeners.get(type) ?? []) handler({ target: this, ...event });
  }
  append(...nodes) { this.children.push(...nodes); }
  appendChild(node) { this.children.push(node); }
  replaceChildren(...nodes) { this.children = [...nodes]; }
  click() { this.dispatch('click'); }
  getContext() { return this.context ?? (this.context = new StubCanvasContext(this)); }
  getBoundingClientRect() { return { width: 900, height: 700, left: 0, top: 0 }; }
  set innerHTML(value) { this._html = value; }
  get innerHTML() { return this._html ?? ''; }
  setPointerCapture() {}
  get clientWidth() { return 900; }
  get clientHeight() { return 700; }
}

class StubImage {
  constructor() {
    this.naturalWidth = 160;
    this.naturalHeight = 64;
    this.onload = null;
    this.onerror = null;
    this._src = '';
  }
  set src(value) {
    this._src = value;
    setTimeout(() => this.onload?.(), 0);
  }
  get src() { return this._src; }
}

function buildDocument() {
  const byId = new Map();
  for (const match of html.matchAll(/id="([^"]+)"/g)) {
    const element = new StubElement(match[1].includes('preview') || match[1] === 'proof' ? 'canvas' : 'div');
    if (element.tagName === 'CANVAS' && match[1] === 'proof') {
      element.width = 640;
      element.height = 300;
    }
    byId.set(match[1], element);
  }
  const created = [];
  const document = {
    querySelector(selector) {
      if (selector.startsWith('#')) return byId.get(selector.slice(1)) ?? null;
      return null;
    },
    createElement(tag) {
      const element = tag === 'canvas' ? new StubCanvas() : new StubElement(tag);
      if (tag === 'canvas') element.classList = new StubClassList();
      created.push(element);
      return element;
    },
    getElementById(id) { return byId.get(id) ?? null; },
  };
  return { byId, document, created };
}

test('demo boots, renders, and exports a manifest + SVG without exceptions', async () => {
  const { byId, document } = buildDocument();
  const callbacks = [];
  const g = globalThis;
  const previous = {
    document: g.document, window: g.window, Image: g.Image, FileReader: g.FileReader,
    Blob: g.Blob, URL: g.URL, requestAnimationFrame: g.requestAnimationFrame,
  };
  let savedBlob = null;
  let savedText = null;
  const stubURL = {
    createObjectURL(blob) { savedBlob = blob; return 'blob:stub'; },
    revokeObjectURL() {},
  };
  const stubWindow = {
    devicePixelRatio: 1,
    addEventListener() {},
  };
  g.document = document;
  g.window = stubWindow;
  g.Image = StubImage;
  g.Blob = class { constructor(parts) { savedText = parts.join(''); } };
  g.URL = stubURL;
  g.requestAnimationFrame = (callback) => { callbacks.push(callback); return callbacks.length; };
  g.FileReader = class {
    readAsDataURL() { setTimeout(() => this.onload?.({ result: 'data:image/png;base64,AAAA' }), 0); }
  };

  try {
    await import(`../demo/main.js?stub=${Date.now()}`);
    // Flush the artwork decode promise chain a few times.
    for (let index = 0; index < 8; index += 1) await new Promise((resolve) => setTimeout(resolve, 0));

    const statusText = byId.get('statusText').textContent;
    assert.match(statusText, /正常|需确认|不合法/);
    const reasons = byId.get('reasons').children;
    assert.ok(reasons.length >= 1);

    // The preview canvas must have drawn something beyond the clear.
    const preview = byId.get('preview');
    const commands = preview.context.commands;
    assert.ok(commands.length > 100, `preview drew ${commands.length} commands`);
    assert.ok(commands.some(([name]) => name === 'fillRect') || commands.some(([name]) => name === 'drawImage'));

    // The flat proof must have drawn the page.
    assert.ok(byId.get('proof').context.commands.length > 10);

    // Export JSON: click it, then reopen the payload through the file input.
    byId.get('exportJson').click();
    assert.ok(savedText && savedText.includes('gsb2.bottle-label-print/v1'));
    const payload = JSON.parse(savedText);
    assert.equal(payload.analysis.status, 'normal');

    // Import: feed the exported JSON back as a File-like object.
    const importInput = byId.get('importFile');
    const file = { name: payload.label.name + '.json', text: async () => savedText };
    Object.defineProperty(importInput, 'files', { value: [file], configurable: true });
    importInput.dispatch('change');
    for (let index = 0; index < 8; index += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(byId.get('statusText').textContent.includes('正常'), true);

    // Export SVG: check it is millimetre-unit SVG with the joint label.
    byId.get('exportSvg').click();
    assert.match(savedText, /<svg/);
    assert.match(savedText, /mm/);

    // Switching to the waisted example must change the verdict.
    const exampleButtons = byId.get('examples').children;
    assert.ok(exampleButtons.length >= 3);
    exampleButtons[1].click();
    assert.match(byId.get('statusText').textContent, /需确认/);
    exampleButtons[2].click();
    assert.match(byId.get('statusText').textContent, /不合法/);
    exampleButtons[0].click();
    assert.match(byId.get('statusText').textContent, /正常/);

    // Dragging the preview must not throw and must orbit the camera.
    preview.dispatch('pointerdown', { clientX: 10, clientY: 10, pointerId: 1 });
    preview.dispatch('pointermove', { clientX: 120, clientY: 30 });
    preview.dispatch('pointerup', {});
    const pending = callbacks.length;
    for (const callback of callbacks.splice(0)) callback();
    assert.ok(pending > 0);

    // Let any artwork-decoding timers and toast timers finish before the
    // stubbed globals are removed; otherwise they would fire after the test
    // and reject against a missing `window`.
    for (let index = 0; index < 16; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  } finally {
    for (const key of Object.keys(previous)) {
      if (previous[key] === undefined) delete g[key];
      else g[key] = previous[key];
    }
  }
});
