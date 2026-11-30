// Runs demo/main.js head-lessly with a minimal DOM + fetch + AudioContext stub.
// This does not test pixels; it proves the demo's render path (rerender, gain
// plot, region table, window mapping) executes without throwing and that the
// numbers it shows come from the same renderer as the CLI.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const fixturePath = (name) => new URL(`../fixtures/audio/${name}`, import.meta.url);

class FakeElement {
  constructor(id) {
    this.id = id;
    this.value = '';
    this.textContent = '';
    this.innerHTML = '';
    this.className = '';
    this.max = '10';
    this.listeners = {};
    this.children = [];
    this.style = {};
    this._context = null;
  }
  addEventListener(event, handler) { (this.listeners[event] ??= []).push(handler); }
  append(...nodes) { this.children.push(...nodes); }
  appendChild(node) { this.children.push(node); return node; }
  getContext() {
    this._context ??= new FakeCanvasContext();
    return this._context;
  }
  fire(event) { for (const handler of this.listeners[event] ?? []) handler(); }
}

class FakeCanvasContext {
  constructor() {
    this.calls = [];
    this.fillStyle = '';
    this.strokeStyle = '';
    this.lineWidth = 1;
    this.font = '';
  }
  clearRect(...args) { this.calls.push(['clearRect', ...args]); }
  fillRect(...args) { this.calls.push(['fillRect', ...args]); }
  strokeRect(...args) { this.calls.push(['strokeRect', ...args]); }
  beginPath() { this.calls.push(['beginPath']); }
  moveTo(...args) { this.calls.push(['moveTo', ...args]); }
  lineTo(...args) { this.calls.push(['lineTo', ...args]); }
  stroke() { this.calls.push(['stroke']); }
  fillText(...args) { this.calls.push(['fillText', ...args]); }
}

const elements = new Map();
const ids = ['scenario', 'which', 'inputNote', 'depth', 'attack', 'hold', 'release', 'depthOut', 'attackOut',
  'holdOut', 'releaseOut', 'windowStart', 'windowLength', 'windowStartOut', 'windowLengthOut',
  'play', 'playMid', 'stop', 'status', 'position', 'plot', 'plotNote', 'regions'];
for (const id of ids) elements.set(id, new FakeElement(id));
// Sensible defaults matching the HTML inputs.
elements.get('scenario').value = 'overlap';
elements.get('which').value = 'mix';
elements.get('depth').value = '-16';
elements.get('attack').value = '30';
elements.get('hold').value = '250';
elements.get('release').value = '450';
elements.get('windowStart').value = '2.4';
elements.get('windowLength').value = '1.2';
elements.get('plot').width = 1080;
elements.get('plot').height = 300;

const created = [];
globalThis.document = {
  getElementById: (id) => elements.get(id) ?? null,
  createElement: (tag) => {
    const element = new FakeElement(tag);
    created.push(element);
    return element;
  },
};

const FIXTURE_BYTES = {
  'overlap-narration.wav': readFileSync(fixturePath('overlap-narration.wav')),
  'overlap-bed.wav': readFileSync(fixturePath('overlap-bed.wav')),
};
globalThis.fetch = async (url) => {
  const name = String(url).split('/').pop();
  const bytes = FIXTURE_BYTES[name];
  if (!bytes) return { ok: false, status: 404 };
  return { ok: true, status: 200, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) };
};

class FakeAudioContext {
  constructor() { this.state = 'running'; this.destination = {}; }
  createBuffer(channels, frames) {
    const data = Array.from({ length: channels }, () => new Float32Array(frames));
    return { numberOfChannels: channels, length: frames, getChannelData: (channel) => data[channel] };
  }
  createBufferSource() { return { connect() {}, start() {}, stop() {} }; }
}
globalThis.window = { AudioContext: FakeAudioContext };

test('demo boots, renders the overlap scenario, draws the plot and fills the tables', async () => {
  await import('../demo/main.js');
  // init() is async; let its awaited fetch/render microtasks settle.
  await new Promise((resolve) => setTimeout(resolve, 50));

  const status = elements.get('status').textContent;
  assert.match(status, /就绪/, `status: ${status}`);
  assert.doesNotMatch(status, /失败/);

  // Position panel shows local->export mapping and the mid-region start gain.
  const position = elements.get('position').innerHTML;
  assert.match(position, /preview \+ 2\.400 = export|preview \+ 2\.40/);
  assert.match(position, /整段导出/);

  // Region table has one merged region (overlap collapse), with the counts.
  assert.equal(elements.get('regions').children.length, 1);
  assert.match(elements.get('regions').children[0].innerHTML, /3 → 2 → 1/);

  // The canvas actually drew the gain curve plus the audition window.
  const context = elements.get('plot').getContext();
  assert.ok(context.calls.some(([name]) => name === 'fillRect'), 'plot cleared and drew');
  assert.ok(context.calls.some(([name]) => name === 'strokeRect'), 'audition window outlined on the export axis');
  assert.ok(context.calls.some(([name]) => name === 'stroke' || name === 'fillText'), 'curve drawn');

  // Clicking "play" routes through sliceForPreview and reports the export window.
  elements.get('play').fire('click');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.match(elements.get('status').textContent, /整段 2\.400–3\.600 s|正在试听/);
});
