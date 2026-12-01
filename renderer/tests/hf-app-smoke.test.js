// Integration smoke test for the browser controller (app/main.js) using a
// minimal DOM/Canvas stub. Real browser rendering is additionally checked by
// `npm run verify` (the same core pipeline writes PNG evidence) and by opening
// http://localhost:4173/app/ in a browser. This test guards the wiring:
// module resolution, control bindings, boot render path, the in-page
// self-check, and the export/ZIP call chain.

import test from 'node:test';
import assert from 'node:assert/strict';

function installDomStub() {
  const putCalls = [];

  class ClassList {
    constructor() { this.set = new Set(); }
    add(...names) { names.forEach((n) => this.set.add(n)); }
    remove(...names) { names.forEach((n) => this.set.delete(n)); }
    toggle(name, force) {
      const has = this.set.has(name);
      const next = force === undefined ? !has : force;
      if (next) this.set.add(name); else this.set.delete(name);
      return next;
    }
    contains(name) { return this.set.has(name); }
  }

  function makeCtx() {
    const target = {
      putImageData(image) { putCalls.push({ w: image.width, h: image.height, len: image.data?.length }); },
    };
    return new Proxy(target, {
      get(t, prop) {
        if (prop in t) return t[prop];
        return () => {};
      },
      set(t, prop, value) { t[prop] = value; return true; },
    });
  }

  class El {
    constructor(tag = 'div') {
      this.tagName = String(tag).toUpperCase();
      this.children = [];
      this.listeners = {};
      this.style = {};
      this.dataset = {};
      this.attributes = {};
      this._classList = new ClassList();
      this.value = '';
      this.checked = false;
      this.type = '';
      this.textContent = '';
      this.innerHTML = '';
      this.width = 300;
      this.height = 150;
      this.files = [];
      this._ctx = null;
    }
    get classList() { return this._classList; }
    addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
    removeEventListener() {}
    dispatch(type, event = {}) {
      for (const fn of this.listeners[type] ?? []) fn.call(this, event);
    }
    setAttribute(k, v) { this.attributes[k] = String(v); }
    getAttribute(k) { return this.attributes[k]; }
    appendChild(child) { this.children.push(child); return child; }
    remove() {}
    getContext() {
      if (!this._ctx) this._ctx = makeCtx();
      return this._ctx;
    }
    getBoundingClientRect() { return { left: 0, top: 0, width: this.width || 1280, height: this.height || 800 }; }
    setPointerCapture() {}
    releasePointerCapture() {}
    hasPointerCapture() { return false; }
    click() { this.dispatch('click'); }
    toBlob(cb) { cb(new Blob([new Uint8Array([137, 80, 78, 71, 1, 2, 3])], { type: 'image/png' })); }
  }

  const ids = new Map();
  const byId = (id) => {
    if (!ids.has(id)) ids.set(id, new El('div'));
    return ids.get(id);
  };

  // Controls mirroring app/index.html data-key elements.
  const controlSpecs = [
    ['physicalWidthMm', 'number', '120'],
    ['physicalHeightMm', 'number', '80'],
    ['spanMm', 'range', '8'],
    ['zeroNorm', 'range', '0.5'],
    ['heightScale', 'range', '1'],
    ['nodataEnabled', 'checkbox', null, true],
    ['nodataRaw', 'number', '65535'],
    ['lightAzDeg', 'range', '20'],
    ['lightElDeg', 'range', '12'],
    ['ambient', 'range', '0.42'],
    ['shadowStrength', 'range', '1'],
    ['shadowsEnabled', 'checkbox', null, true],
    ['camAzDeg', 'range', '-24'],
    ['camElDeg', 'range', '52'],
    ['zoom', 'range', '1'],
    ['material', 'select', 'plaster'],
    ['skirt', 'checkbox', null, true],
    ['annotations', 'checkbox', null, true],
  ];
  const controls = controlSpecs.map(([key, type, value, checked]) => {
    const el = new El(type === 'select' ? 'select' : 'input');
    el.dataset.key = key;
    el.type = type === 'select' ? 'select-one' : type;
    if (value !== null) el.value = value;
    if (checked !== undefined) el.checked = checked;
    if (key === 'material') ids.set('materialSelect', el);
    return el;
  });

  const segButtons = ['shade', 'mask', 'category'].map((mode) => {
    const el = new El('button');
    el.dataset.mode = mode;
    return el;
  });
  const presetButtons = ['top', 'rightLow', 'leftLow', 'labelRake'].map((id) => {
    const el = new El('button');
    el.dataset.lightPreset = id;
    return el;
  });
  const camPresetButtons = ['front', 'oblique', 'edge'].map((id) => {
    const el = new El('button');
    el.dataset.camPreset = id;
    return el;
  });
  const sampleButtons = ['steps', 'ridges', 'lowangle'].map((id) => {
    const el = new El('button');
    el.dataset.sample = id;
    return el;
  });

  const view = byId('view');
  view.tagName = 'CANVAS';
  view.width = 1280;
  view.height = 800;
  for (const [id, w, h] of [['thumbFront', 420, 262], ['thumbFrontMask', 420, 262], ['thumbMainMask', 420, 262]]) {
    const c = byId(id);
    c.tagName = 'CANVAS';
    c.width = w;
    c.height = h;
  }
  byId('exportWidth').value = '1600';
  byId('albedoColor').value = '#e4ddce';

  globalThis.document = {
    getElementById: byId,
    createElement: (tag) => new El(tag),
    querySelectorAll(selector) {
      if (selector === '[data-key]') return controls;
      if (selector === '.seg') return segButtons;
      if (selector === '[data-light-preset]') return presetButtons;
      if (selector === '[data-cam-preset]') return camPresetButtons;
      if (selector === '[data-sample]') return sampleButtons;
      return [];
    },
    querySelector(selector) {
      const m = selector.match(/data-key="([^"]+)"/);
      if (m) return controls.find((c) => c.dataset.key === m[1]) ?? null;
      return null;
    },
    body: new El('body'),
  };
  globalThis.window = { addEventListener() {}, removeEventListener() {} };
  if (!globalThis.ImageData) {
    globalThis.ImageData = class ImageDataShim {
      constructor(data, width, height) { this.data = data; this.width = width; this.height = height; }
    };
  }
  globalThis.URL.createObjectURL = () => 'blob:stub-url';
  globalThis.URL.revokeObjectURL = () => {};

  return { ids, controls, segButtons, putCalls };
}

test('app controller boots, renders, self-checks and exports through the DOM wiring', async () => {
  const dom = installDomStub();
  await import('../app/main.js');

  // Boot loads the steps sample (fetch fails on relative URL in Node and the
  // controller falls back to the deterministic generator) and renders.
  await new Promise((r) => setTimeout(r, 120));
  assert.ok(dom.putCalls.some((c) => c.w === 1280 && c.h === 800), 'main canvas received a frame');
  assert.ok(dom.putCalls.some((c) => c.w === 420 && c.h === 262), 'thumbnail canvases received frames');
  assert.match(dom.ids.get('sourceInfo').textContent, /steps|台阶/);

  // Changing the low-angle light slider schedules a shadow recompute + render.
  const lightEl = dom.controls.find((c) => c.dataset.key === 'lightElDeg');
  lightEl.value = '6';
  lightEl.dispatch('input');
  await new Promise((r) => setTimeout(r, 140));
  assert.ok(dom.putCalls.length > 3, 'slider interaction triggered re-render');
  assert.equal(dom.ids.get('compassLabel').textContent.includes('6°'), true);

  // Mode tabs switch the presented buffer without errors.
  dom.segButtons.find((b) => b.dataset.mode === 'mask').dispatch('click');
  await new Promise((r) => setTimeout(r, 140));

  // In-page self-check runs all three datasets and reports 18/18.
  dom.ids.get('btnSelfCheck').dispatch('click');
  const output = dom.ids.get('selfCheckOutput');
  assert.match(output.innerHTML, /18\/18/);
  assert.ok(!output.innerHTML.includes('class="fail"'), `self-check had failures: ${output.innerHTML.slice(0, 500)}`);

  // ZIP export: full bundle + annotation hook + zip download chain.
  dom.ids.get('btnExportZip').dispatch('click');
  await new Promise((r) => setTimeout(r, 800));
  const toast = dom.ids.get('toast').textContent;
  assert.match(toast, /已导出对照包/, `zip export toast was: ${toast}`);

  // HTML-only export also completes.
  dom.ids.get('btnExportHtml').dispatch('click');
  await new Promise((r) => setTimeout(r, 800));
  assert.match(dom.ids.get('toast').textContent, /对照页已下载/);
});
