// 浏览器交互层的 Node 冒烟测试：用最小 DOM/Canvas 桩加载 app/app.js，
// 验证模块图、启动流程、自动示例转换与各渲染函数不抛错（npm run smoke:app）。
// 真实浏览器渲染仍以 npm run serve 后打开 /app/ 为准。
import { pathToFileURL } from 'node:url';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

function makeCtx() {
  const target = {
    canvas: null,
    fillStyle: '#000', strokeStyle: '#000', lineWidth: 1, font: '14px sans-serif',
    textAlign: 'left', textBaseline: 'top', globalAlpha: 1,
    measureText: () => ({ width: 120, actualBoundingBoxAscent: 10 }),
    getImageData: (x, y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }),
    createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }),
  };
  return new Proxy(target, {
    get(t, prop) {
      if (prop in t) return t[prop];
      if (typeof prop === 'string') return () => {}; // 任何未实现的 Canvas 方法都是 no-op
      return undefined;
    },
    set(t, prop, value) { t[prop] = value; return true; },
  });
}

function makeEl(id) {
  const el = {
    id, tagName: 'DIV', hidden: false, disabled: false, value: '', checked: false,
    textContent: '', innerHTML: '', width: 800, height: 600, clientWidth: 1000, clientHeight: 800,
    style: {}, dataset: {}, files: [], childNodes: [],
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    addEventListener() {}, removeEventListener() {},
    appendChild(child) { el.childNodes.push(child); return child; },
    remove() {}, click() {},
    setPointerCapture() {}, releasePointerCapture() {}, focus() {},
    getContext: () => makeCtx(),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1000, height: 1400, right: 1000, bottom: 1400 }),
    querySelector: () => makeEl('q'),
    querySelectorAll: () => [],
    closest: () => null,
    toBlob: (cb) => cb(null),
  };
  return el;
}

const els = new Map();
const documentStub = {
  getElementById: (id) => {
    if (!els.has(id)) els.set(id, makeEl(id));
    return els.get(id);
  },
  querySelector: () => makeEl('qs'),
  querySelectorAll: () => [],
  createElement: (tag) => { const el = makeEl('created-' + tag); el.tagName = String(tag).toUpperCase(); return el; },
  addEventListener() {},
  body: makeEl('body'),
};

globalThis.document = documentStub;
globalThis.window = globalThis;
globalThis.addEventListener = () => {};
globalThis.removeEventListener = () => {};
globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
globalThis.ImageData = class ImageData { constructor(data, w, h) { this.data = data; this.width = w; this.height = h; } };
globalThis.requestAnimationFrame = (cb) => setTimeout(() => cb(performance.now()), 0);
globalThis.cancelAnimationFrame = (id) => clearTimeout(id);

let failures = 0;
process.on('unhandledRejection', (error) => { console.error('UNHANDLED REJECTION:', error); failures += 1; process.exit(1); });

try {
  await import(pathToFileURL(resolve(here, '../app/app.js')).href);
  console.log('app.js module loaded and top-level wiring executed');
} catch (error) {
  console.error('APP MODULE LOAD FAILED:', error);
  process.exit(1);
}

// 等待末尾自动 loadSample() 的异步转换链完成
await new Promise((r) => setTimeout(r, 1500));

const regionList = els.get('region-list');
const hintList = els.get('hint-list');
const statusFile = els.get('status-file');
console.log('touched ids:', [...els.keys()].join(','));
console.log('toast:', els.get('toast')?.textContent || '(none)');
console.log('status-file text:', statusFile?.textContent);
const regionHtml = (regionList?.childNodes || []).map((n) => n.innerHTML || '').join('\n');
const hintHtml = (hintList?.childNodes || []).map((n) => n.innerHTML || '').join('\n');
console.log('region list items:', regionList?.childNodes?.length, '| html has r-masthead:', regionHtml.includes('r-masthead'));
console.log('hint list items:', hintList?.childNodes?.length);
console.log('report size:', els.get('rep-size')?.textContent, '| overlaps:', els.get('rep-overlaps')?.textContent, '| hints:', els.get('rep-hints')?.textContent);
if (!statusFile?.textContent?.includes('程序生成示例')) {
  console.error('SMOKE FAIL: auto sample did not load');
  process.exit(1);
}
if (!regionHtml.includes('r-masthead') || !regionHtml.includes('r-stamp')) {
  console.error('SMOKE FAIL: region list did not render sample regions');
  process.exit(1);
}
console.log('APP SMOKE OK');
process.exit(failures ? 1 : 0);
