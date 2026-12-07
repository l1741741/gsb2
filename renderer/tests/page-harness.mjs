/**
 * Runs demo/proof.js under Node with a small DOM + Canvas shim.
 *
 * This does not replace a real browser, but it executes the page's real code
 * paths (table loading, sampling, placement, compositing, panels, export and
 * swing input) and catches logic/API regressions. It uses the shared PNG codec
 * for image decoding and a software Canvas 2D context for drawImage.
 *
 * Run: node --test tests/page.test.js
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodePng } from '../tools/png.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const demoDir = path.join(here, '..', 'demo');
const assetDir = path.join(demoDir, 'assets', 'turntable');

// ---------------------------------------------------------------------------
// Canvas shim
// ---------------------------------------------------------------------------
class ImageDataShim {
  constructor(data, width, height) {
    this.data = data;
    this.width = width;
    this.height = height;
  }
}

class Context2D {
  constructor(canvas) {
    this.canvas = canvas;
    this.width = canvas.width;
    this.height = canvas.height;
    this.pixels = new Uint8ClampedArray(canvas.width * canvas.height * 4);
    this.globalAlpha = 1;
    this.globalCompositeOperation = 'source-over';
    this.imageSmoothingEnabled = true;
    this.fillStyle = '#000';
    this.strokeStyle = '#000';
    this.lineWidth = 1;
    this.font = '10px sans-serif';
    this.setLineDash = () => {};
    this.calls = [];
  }

  clearRect(x, y, width, height) {
    this.calls.push(['clearRect', x, y, width, height]);
    for (let py = Math.max(0, y); py < Math.min(this.height, y + height); py += 1) {
      for (let px = Math.max(0, x); px < Math.min(this.width, x + width); px += 1) {
        this.pixels.fill(0, (py * this.width + px) * 4, (py * this.width + px) * 4 + 4);
      }
    }
  }

  fillRect(x, y, width, height) {
    this.calls.push(['fillRect', x, y, width, height]);
    const colour = parseColour(this.fillStyle);
    if (!colour) return;
    for (let py = Math.max(0, Math.floor(y)); py < Math.min(this.height, Math.ceil(y + height)); py += 1) {
      for (let px = Math.max(0, Math.floor(x)); px < Math.min(this.width, Math.ceil(x + width)); px += 1) {
        const offset = (py * this.width + px) * 4;
        const alpha = colour.a / 255;
        const outAlpha = alpha + (this.pixels[offset + 3] / 255) * (1 - alpha);
        if (outAlpha <= 0) continue;
        this.pixels[offset] = (colour.r * alpha + this.pixels[offset] * (1 - alpha)) / outAlpha;
        this.pixels[offset + 1] = (colour.g * alpha + this.pixels[offset + 1] * (1 - alpha)) / outAlpha;
        this.pixels[offset + 2] = (colour.b * alpha + this.pixels[offset + 2] * (1 - alpha)) / outAlpha;
        this.pixels[offset + 3] = outAlpha * 255;
      }
    }
  }

  strokeRect() {}
  beginPath() {}
  moveTo() {}
  lineTo() {}
  arc() {}
  stroke() {}
  fill() {}
  fillText() {}
  save() {}
  restore() {}

  createLinearGradient() {
    const stops = [];
    return { stops, addColorStop(offset, colour) { stops.push({ offset, colour }); } };
  }

  createImageData(width, height) {
    return new ImageDataShim(new Uint8ClampedArray(width * height * 4), width, height);
  }

  getImageData(x, y, width, height) {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let py = 0; py < height; py += 1) {
      for (let px = 0; px < width; px += 1) {
        const source = ((y + py) * this.width + (x + px)) * 4;
        data.set(this.pixels.subarray(source, source + 4), (py * width + px) * 4);
      }
    }
    return new ImageDataShim(data, width, height);
  }

  putImageData(imageData, x, y) {
    for (let py = 0; py < imageData.height; py += 1) {
      for (let px = 0; px < imageData.width; px += 1) {
        const source = (py * imageData.width + px) * 4;
        const target = ((y + py) * this.width + (x + px)) * 4;
        if (target < 0 || target >= this.pixels.length) continue;
        this.pixels.set(imageData.data.subarray(source, source + 4), target);
      }
    }
  }

  drawImage(image, sx, sy, sw, sh, dx, dy, dw, dh) {
    if (arguments.length === 3) {
      // drawImage(image, dx, dy): used by the proof page to stamp the cleared
      // composite onto the stage.
      dx = sx;
      dy = sy;
      sx = 0;
      sy = 0;
      sw = image.width;
      sh = image.height;
      dw = image.width;
      dh = image.height;
    }
    this.calls.push(['drawImage', image.id ?? null, sx, sy, sw, sh, dx, dy, dw, dh]);
    const source = image.pixels ?? image.getContext('2d').pixels;
    const sourceWidth = image.width;
    const sourceHeight = image.height;
    if (!source) throw new TypeError('drawImage source has no pixels');
    for (let y = 0; y < dh; y += 1) {
      const sourceY = Math.min(sourceHeight - 1, Math.floor(sy + ((y + 0.5) / dh) * sh));
      for (let x = 0; x < dw; x += 1) {
        const sourceX = Math.min(sourceWidth - 1, Math.floor(sx + ((x + 0.5) / dw) * sw));
        const targetX = Math.floor(dx + x);
        const targetY = Math.floor(dy + y);
        if (targetX < 0 || targetY < 0 || targetX >= this.width || targetY >= this.height) continue;
        const sourceOffset = (sourceY * sourceWidth + sourceX) * 4;
        const targetOffset = (targetY * this.width + targetX) * 4;
        const sourceAlpha = source[sourceOffset + 3] * this.globalAlpha;
        if (sourceAlpha === 0) continue;
        // Straight-alpha "source-over" is fine here: both sides store straight
        // alpha, matching the browser's drawImage semantics closely enough.
        const sa = sourceAlpha / 255;
        const da = this.pixels[targetOffset + 3] / 255;
        const outAlpha = sa + da * (1 - sa);
        if (outAlpha <= 0) continue;
        for (let channel = 0; channel < 3; channel += 1) {
          this.pixels[targetOffset + channel] = (
            source[sourceOffset + channel] * sa
            + this.pixels[targetOffset + channel] * da * (1 - sa)
          ) / outAlpha;
        }
        this.pixels[targetOffset + 3] = outAlpha * 255;
      }
    }
  }

  toDataURL() {
    // A stable, inspectable representation for tests: dimensions plus a hash.
    const digest = hashPixels(this.pixels);
    return `data:image/png;base64,${Buffer.from(`harness:${this.width}x${this.height}:${digest}`).toString('base64')}`;
  }

  toBlob(callback) {
    callback(new BlobStub(this.toDataURL()));
  }
}

class BlobStub {
  constructor(type) {
    this.type = type;
  }
}

function hashPixels(pixels) {
  let hash = 2166136261;
  for (let index = 0; index < pixels.length; index += 1) {
    hash ^= pixels[index];
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}

function parseColour(value) {
  if (value && typeof value === 'object' && Array.isArray(value.stops)) {
    // Approximate a linear gradient by its middle stop; enough for previews.
    const stops = value.stops;
    if (stops.length === 0) return null;
    return parseColour(stops[Math.floor(stops.length / 2)].colour);
  }
  if (typeof value !== 'string') return null;
  const hex = /^#([0-9a-f]{6})$/i.exec(value);
  if (hex) {
    const number = Number.parseInt(hex[1], 16);
    return { r: (number >> 16) & 255, g: (number >> 8) & 255, b: number & 255, a: 255 };
 }
  const rgba = /^rgba?\(([^)]+)\)/.exec(value);
  if (rgba) {
    const parts = rgba[1].split(',').map((part) => Number.parseFloat(part.trim()));
    return { r: parts[0], g: parts[1], b: parts[2], a: parts[3] === undefined ? 255 : parts[3] * 255 };
  }
  return null;
}

class ElementShim {
  constructor(tagName) {
    this.tagName = tagName;
    this.attributes = new Map();
    this.listeners = new Map();
    this.children = [];
    this.textContent = '';
    this.innerHTML = '';
    this.value = '';
    this.checked = false;
    this.className = '';
    this.classList = {
      add: () => {},
      remove: () => {},
    };
  }

  addEventListener(type, handler) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(handler);
  }

  dispatch(type, properties = {}) {
    const event = { type, target: this, ...properties };
    for (const handler of this.listeners.get(type) ?? []) handler(event);
    return event;
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }

  getAttribute(name) {
    return this.attributes.get(name) ?? null;
  }

  append(child) {
    this.children.push(child);
  }

  remove() {}

  click() {
    this.dispatch('click');
  }

  querySelectorAll(selector) {
    if (selector === 'li') return this.items ?? [];
    if (selector === '[data-thumb]') {
      // Rebuild one 72×72 canvas shim per rendered thumbnail, reading the ids
      // the page just wrote into its markup.
      return [...this.innerHTML.matchAll(/data-thumb="([^"]+)"/g)].map((match) => {
        const canvas = new CanvasShim(72, 72);
        canvas.dataset = { thumb: match[1] };
        return canvas;
      });
    }
    return [];
  }

  setPointerCapture() {}
  releasePointerCapture() {}
  hasPointerCapture() { return false; }
}

class CanvasShim extends ElementShim {
  constructor(width = 300, height = 150) {
    super('canvas');
    this.width = width;
    this.height = height;
    this._context = null;
  }

  getContext(type) {
    if (type !== '2d') return null;
    if (!this._context) this._context = new Context2D(this);
    return this._context;
  }

  toBlob(callback) {
    this.getContext('2d').toBlob(callback);
  }

  toDataURL() {
    return this.getContext('2d').toDataURL();
  }
}

// ---------------------------------------------------------------------------
// DOM shim
// ---------------------------------------------------------------------------
const assetCache = new Map();
function decodeAssets() {
  return (url) => {
    const cache = assetCache;
    if (cache.has(url)) return cache.get(url);
    const name = url.replace(/^.*assets\/turntable\//, '');
    const file = path.join(assetDir, name);
    const promise = fs.readFile(file)
      .then((buffer) => {
        const decoded = decodePng(buffer);
        return {
          id: name,
          width: decoded.width,
          height: decoded.height,
          naturalWidth: decoded.width,
          naturalHeight: decoded.height,
          pixels: decoded.data,
        };
      });
    cache.set(url, promise);
    return promise;
  };
}

async function createPage({ angle = 350, mode = 'blend', table = 'manifest.json' } = {}) {
  const elements = new Map();
  const element = (id) => {
    if (!elements.has(id)) elements.set(id, new ElementShim('div'));
    return elements.get(id);
  };
  const stage = new CanvasShim(900, 560);
  stage.id = 'stage';
  const compareNaive = new CanvasShim(200, 150);
  const comparePre = new CanvasShim(200, 150);
  // The page ships with these toggles checked; mirror that in the shim.
  element('guide-toggle').checked = true;
  element('anchors-toggle').checked = true;
  const modeNearestCanvas = new CanvasShim(150, 150);
  const modeBlendCanvas = new CanvasShim(150, 150);



  const documentShim = {
    querySelector(selector) {
      if (selector === '#stage') return stage;
      if (selector === '#compare-naive') return compareNaive;
      if (selector === '#compare-pre') return comparePre;
      if (selector === '#mode-nearest-canvas') return modeNearestCanvas;
      if (selector === '#mode-blend-canvas') return modeBlendCanvas;
      return element(selector.replace(/^#/, ''));
    },
    createElement(tag) {
      return tag === 'canvas' ? new CanvasShim() : new ElementShim(tag);
    },
    body: new ElementShim('body'),
  };

  const imageLoader = decodeAssets();
  class ImageShim {
    constructor() {
      this.naturalWidth = 0;
      this.naturalHeight = 0;
      this._loaders = new Map();
      this._src = '';
    }

    addEventListener(type, handler) {
      if (!this._loaders.has(type)) this._loaders.set(type, []);
      this._loaders.get(type).push(handler);
    }

    set src(value) {
      this._src = value;
      imageLoader(value).then((image) => {
        this.width = image.width;
        this.height = image.height;
        this.naturalWidth = image.naturalWidth;
        this.naturalHeight = image.naturalHeight;
        this.pixels = image.pixels;
        this.id = image.id;
        for (const handler of this._loaders.get('load') ?? []) handler();
      }, (error) => {
        for (const handler of this._loaders.get('error') ?? []) handler();
      });
    }

    get src() { return this._src; }
  }

  const pending = new Set();
  class AnimationFrame {
    static request(callback) {
      const handle = setTimeout(() => {
        pending.delete(handle);
        callback(performance.now());
      }, 0);
      pending.add(handle);
      return handle;
    }

    static cancel(handle) {
      clearTimeout(handle);
      pending.delete(handle);
    }
  }


  const search = new URLSearchParams();
  search.set('angle', String(angle));
  search.set('mode', mode);
  search.set('table', table === 'manifest-broken.json' ? 'broken' : 'good');

  const fetchShim = async (url) => {
    const name = url.replace(/^.*\/assets\/turntable\//, '');
    const file = path.join(assetDir, name);
    try {
      const text = await fs.readFile(file, 'utf8');
      return { ok: true, status: 200, json: async () => JSON.parse(text) };
    } catch {
      return { ok: false, status: 404, json: async () => { throw new Error('404'); } };
    }
  };

  const locationShim = {
    search: `?${search.toString()}`,
    href: 'http://example.test/demo/proof.html',
  };

  const URLShim = {
    createObjectURL: (blob) => {
      downloads.push(blob);
      return `blob:harness/${downloads.length}`;
    },
    revokeObjectURL: () => {},
  };
  const downloads = [];

  // The page module reads `document`, `window`, `fetch`, `Image`,
  // `location`, `requestAnimationFrame`, and `performance`. Provide them in
  // one dynamic-import scope by installing globals temporarily.
  const globals = {
    document: documentShim,
    Image: ImageShim,
    fetch: fetchShim,
    location: locationShim,
    requestAnimationFrame: AnimationFrame.request,
    cancelAnimationFrame: AnimationFrame.cancel,
    Blob: BlobStub,
    URL: URLShim,
    performance,
    setTimeout,
    clearTimeout,
  };
  const previous = new Map();
  for (const [key, value] of Object.entries(globals)) {
    previous.set(key, globalThis[key]);
    globalThis[key] = value;
  }
  globalThis.window = globalThis;

  const pageModule = await import(`../demo/proof.js?harness=${Date.now()}`);
  void pageModule;

  // Let pending image loads, fetches and animation frames settle.
  await settle(pending);
  await waitFor(() => stage.getContext('2d').calls.some((call) => call[0] === 'drawImage'));

  const proof = globalThis.window.__proof;
  const restoreGlobals = () => {
    for (const [key, value] of previous) globalThis[key] = value;
  };

  return {
    proof,
    stage,
    compareNaive,
    comparePre,
    modeNearestCanvas,
    modeBlendCanvas,
    ui: {
      angleValue: element('angle-value'),
      manifestStatus: element('manifest-status'),
      issueList: element('issue-list'),
      layers: element('layers'),
      exportNote: element('export-note'),
      compareNote: element('compare-note'),
      compareMetric: element('compare-metric'),
      modesNote: element('modes-note'),
      hudSample: element('hud-sample'),
      hudAngle: element('hud-angle'),
      hudSweep: element('hud-sweep'),
      modeNearest: element('mode-nearest'),
      modeBlend: element('mode-blend'),
      range: element('angle-range'),
      input: element('angle-input'),
      sweep: element('sweep-toggle'),
      exportButton: element('export-png'),
      loadGood: element('load-good'),
      loadBroken: element('load-broken'),
      reset: element('reset'),
      guides: element('guide-toggle'),
      anchors: element('anchors-toggle'),
      stage,
    },
    downloads,
    images: () => new Map([...assetCache].map(([url, promise]) => [url, promise])),
    restoreGlobals,
    settle: () => settle(pending),
  };
}


function settle(pending, timeout = 200) {
  return new Promise((resolve) => {
    const started = Date.now();
    const check = () => {
      if (pending.size === 0 || Date.now() - started > timeout) {
        // Give the event loop one more turn for fetch continuations.
        setTimeout(resolve, 20);
        return;
      }
      setTimeout(check, 5);
    };
    check();
  });
}

function waitFor(predicate, timeout = 1000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const check = () => {
      if (predicate()) return resolve();
      if (Date.now() - started > timeout) return reject(new Error('condition timed out'));
      setTimeout(check, 10);
      return undefined;
    };
    check();
  });
}

export { createPage, CanvasShim, Context2D };
