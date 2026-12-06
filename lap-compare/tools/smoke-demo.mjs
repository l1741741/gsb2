/**
 * Headless smoke test for the demo page.
 *
 * jsdom has no Canvas 2D implementation, so this substitutes a recording
 * context. The point is not pixel output: it verifies that index.html +
 * main.js load, parse the built-in session, analyse it, and render the lap and
 * comparison panels with the expected content.
 */

import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

const html = await readFile(join(root, 'demo', 'index.html'), 'utf8');
const dom = new JSDOM(html, {
  url: 'http://localhost/demo/',
  pretendToBeVisual: true,
  runScripts: 'outside-only',
});

const { window } = dom;

class RecordingContext {
  constructor(canvas) {
    this.canvas = canvas;
    this.calls = [];
  }
  setTransform() {}
  clearRect() {}
  fillRect() {}
  fillText() {}
  strokeText() {}
  beginPath() {}
  moveTo() {}
  lineTo() {}
  arc() {}
  roundRect() {}
  fill() {}
  stroke() {}
  save() {}
  restore() {}
  setLineDash() {}
  get globalAlpha() { return 1; }
  set globalAlpha(_value) {}
}

window.HTMLCanvasElement.prototype.getContext = function getContext(type) {
  if (type !== '2d') return null;
  if (!this.__ctx) this.__ctx = new RecordingContext(this);
  return this.__ctx;
};
Object.defineProperty(window.HTMLCanvasElement.prototype, 'clientWidth', { get: () => 960, configurable: true });
Object.defineProperty(window.HTMLCanvasElement.prototype, 'clientHeight', { get: () => 520, configurable: true });

const sessionText = await readFile(join(root, 'data', 'demo-session.json'), 'utf8');
window.fetch = async () => ({ ok: true, status: 200, json: async () => JSON.parse(sessionText) });

const realSetTimeout = globalThis.setTimeout;
globalThis.window = window;
globalThis.document = window.document;
globalThis.devicePixelRatio = 1;
globalThis.requestAnimationFrame = (callback) => realSetTimeout(() => callback(16), 16);
globalThis.URL.createObjectURL = () => 'blob:stub';
globalThis.URL.revokeObjectURL = () => {};
globalThis.fetch = window.fetch;

await import(pathToFileURL(join(root, 'demo', 'main.js')).href);

// Let the session load and one animation frame render.
await new Promise((resolve) => realSetTimeout(resolve, 120));

function panelText(id) {
  return window.document.querySelector(id).textContent.replace(/\s+/g, ' ').trim();
}

const checks = [];
function check(name, condition) {
  checks.push({ name, ok: Boolean(condition) });
}

check('track name shows the built-in track', panelText('#trackName').includes('回程夹道测试场'));
const laps = panelText('#panel-laps');
check('all four demo laps are listed', ['快圈（基准）', '慢圈（中段慢）', '误入维修区', '起终线倒车'].every((label) => laps.includes(label)));
check('suspect lap reasons are printed', laps.includes('S2') && laps.includes('起终线'));
check('valid laps carry lap times', laps.includes('圈时'));

const compare = panelText('#panel-compare');
check('comparison is allowed for two valid laps', compare.includes('可对比'));
check('sector delta table is rendered', compare.includes('赛段') && compare.includes('基准'));
check('first loss summary is shown', compare.includes('最先开始丢时间'));

const checkPanel = panelText('#panel-check');
check('coordinate verification lists units and bounds', checkPanel.includes('包围盒') && checkPanel.includes('起终线中点'));
check('sector progress is listed', checkPanel.includes('S1') && checkPanel.includes('进度'));

const readout = panelText('#readout');
check('readout shows time and progress', readout.includes('时间') && readout.includes('进度'));

// Switch to follow-progress mode and make sure the label follows.
const modeButton = window.document.querySelector('#modeSeg button[data-mode="progress"]');
modeButton.click();
await new Promise((resolve) => realSetTimeout(resolve, 60));
check('mode switch updates the hint', panelText('#modeHint').includes('同一进度'));
check('scrub label shows a distance', panelText('#scrubValue').includes('m'));

const suspectSelect = window.document.querySelector('select[data-lap-select="pit"]');
suspectSelect.value = 'cmp';
suspectSelect.dispatchEvent(new window.Event('change'));
await new Promise((resolve) => realSetTimeout(resolve, 60));
const blocked = panelText('#panel-compare');
check('suspect compare is refused with a reason', blocked.includes('不生成圈间差值') && blocked.includes('S2'));

let failures = 0;
for (const { name, ok } of checks) {
  console.log(`${ok ? 'ok' : 'FAIL'} - ${name}`);
  if (!ok) failures += 1;
}
console.log(`\n${checks.length - failures}/${checks.length} checks passed`);
if (failures > 0) process.exitCode = 1;
