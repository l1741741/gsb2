// Headless smoke test for the browser preview module: a tiny DOM/canvas stub
// checks that the module loads, renders and seeks without throwing.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const ROOT = pathToFileURL('/Users/lichao/works/gsb2/tasks/48962/repo/focus-menu/');

const canvasMethods = [
  'clearRect', 'fillRect', 'strokeRect', 'fillText', 'beginPath', 'rect', 'clip',
  'save', 'restore', 'setLineDash', 'fill', 'stroke',
];

class FakeElement {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.dataset = {};
    this.style = {};
    this.listeners = {};
    this.value = '';
    this.textContent = '';
    this.className = '';
    this.ctx2d = null;
    this.classList = {
      toggle: (name, on) => {
        const parts = this.className.split(/\s+/).filter(Boolean);
        const has = parts.includes(name);
        if (on && !has) parts.push(name);
        if (!on && has) parts.splice(parts.indexOf(name), 1);
        this.className = parts.join(' ');
      },
      add: (name) => { if (!this.className.split(/\s+/).includes(name)) this.className = `${this.className} ${name}`.trim(); },
    };
    this.min = '0';
    this.max = '0';
    this.width = 960;
    this.height = 540;
  }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = [...nodes]; }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  querySelector(selector) {
    if (selector === '.step.active') {
      return this.children.find((child) => child instanceof FakeElement && child.className.includes('active')) ?? null;
    }
    return null;
  }
  scrollIntoView() {}
  getContext() {
    if (this.tagName !== 'CANVAS') return null;
    if (this.ctx2d) return this.ctx2d;
    const ctx = {
      canvas: this,
      fillStyle: '', strokeStyle: '', lineWidth: 1, font: '', globalAlpha: 1, textAlign: 'left', textBaseline: 'top',
    };
    for (const name of canvasMethods) ctx[name] = () => {};
    ctx.measureText = () => ({ width: 10 });
    this.ctx2d = ctx;
    return ctx;
  }
}

const selectors = [
  '#scene', '#recording', '#recording-note', '#prev', '#next', '#play', '#reset', '#scrub',
  '#step-label', '#step-total', '#seek', '#seek-go', '#seek-result', '#steps', '#state',
  '#scroll', '#reason', '#candidates-wrap', '#checks',
];
const elements = new Map(selectors.map((selector) => [selector, new FakeElement(selector === '#scene' ? 'canvas' : 'div')]));
elements.get('#scene').tagName = 'CANVAS';
elements.get('#recording').tagName = 'SELECT';


class HTMLSelectElement extends FakeElement {}
class HTMLInputElement extends FakeElement {}
class HTMLButtonElement extends FakeElement {}
class HTMLCanvasElement extends FakeElement {}
class HTMLDivElement extends FakeElement {}
class HTMLSpanElement extends FakeElement {}
class HTMLElement extends FakeElement {}
Object.assign(globalThis, { HTMLSelectElement, HTMLInputElement, HTMLButtonElement, HTMLCanvasElement, HTMLDivElement, HTMLSpanElement, HTMLElement });

for (const [selector, element] of elements) {
  if (selector === '#scene') Object.setPrototypeOf(element, HTMLCanvasElement.prototype);
  else if (selector === '#recording') Object.setPrototypeOf(element, HTMLSelectElement.prototype);
  else if (selector === '#scrub' || selector === '#seek') Object.setPrototypeOf(element, HTMLInputElement.prototype);
  else if (selector === '#prev' || selector === '#next' || selector === '#play' || selector === '#reset' || selector === '#seek-go') Object.setPrototypeOf(element, HTMLButtonElement.prototype);
  else if (selector === '#step-label' || selector === '#step-total') Object.setPrototypeOf(element, HTMLSpanElement.prototype);
  else Object.setPrototypeOf(element, HTMLDivElement.prototype);
}

globalThis.document = {
  baseURI: new URL('preview/index.html', ROOT).href,
  querySelector: (selector) => elements.get(selector) ?? null,
  createElement: (tag) => new FakeElement(tag),
  addEventListener: () => {},
};
globalThis.window = { addEventListener: () => {} };
globalThis.fetch = async (url) => {
  const path = String(url).replace(ROOT.href, '');
  const text = readFileSync(new URL(path, ROOT), 'utf8');
  return { ok: true, status: 200, json: async () => JSON.parse(text) };
};

const errors = [];
process.on('unhandledRejection', (error) => errors.push(String(error)));

await import(new URL('dist/preview/main.js', ROOT).href);
await new Promise((resolve) => setTimeout(resolve, 40));

function textOf(node) {
  if (typeof node === 'string') return node;
  return [node.textContent, ...node.children.map(textOf)].filter(Boolean).join(' ');
}

const labels = [];
labels.push(['load', elements.get('#step-total').textContent, elements.get('#steps').children.length, elements.get('#state').children.length]);
labels.push(['checks', elements.get('#checks').children.map(textOf)]);

elements.get('#next').listeners.click[0]();
labels.push(['next', elements.get('#step-label').textContent, elements.get('#reason').textContent.slice(0, 80)]);

elements.get('#seek').value = '10';
elements.get('#seek-go').listeners.click[0]();
labels.push(['seek10', elements.get('#step-label').textContent, elements.get('#seek-result').children.map(textOf)]);

elements.get('#recording').value = 'scenario-b';
elements.get('#recording').listeners.change[0]();
await new Promise((resolve) => setTimeout(resolve, 40));
labels.push(['switchB', elements.get('#step-total').textContent, elements.get('#steps').children.length, elements.get('#checks').children.map(textOf)]);
labels.push(['errors', errors]);

console.log(JSON.stringify(labels, null, 2));
if (errors.length > 0) process.exitCode = 1;
