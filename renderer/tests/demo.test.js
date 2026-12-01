import test from 'node:test';
import assert from 'node:assert/strict';
import { installDemoDom } from './demo-dom.js';
import { parseSVGLines } from '../src/wireframe/svg.js';

const dom = installDemoDom();
const errors = [];
const originalError = console.error;
console.error = (...args) => { errors.push(args.join(' ')); };

await import('../demo/wireframe-main.js');
const demo = globalThis.window.__wireframeDemo;

test.after(() => {
  console.error = originalError;
  dom.restore();
});

function canvasSegments() {
  return dom.canvas.getContext('2d').segments();
}

test('demo boots with the stepped block and draws the layout it computed', () => {
  assert.ok(demo, 'the demo must expose its state for verification');
  const layout = demo.getLayout();
  assert.ok(layout.segments.length > 0);
  assert.equal(dom.document.querySelector('#error').hidden, true);
  // canvas draws exactly the laid-out segments, in the same order
  const drawn = canvasSegments();
  assert.equal(drawn.length, layout.segments.length);
  for (let i = 0; i < drawn.length; i += 1) {
    assert.equal(drawn[i].start.x, layout.segments[i].start.x);
    assert.equal(drawn[i].start.y, layout.segments[i].start.y);
    assert.equal(drawn[i].end.x, layout.segments[i].end.x);
    assert.equal(drawn[i].end.y, layout.segments[i].end.y);
  }
});

test('SVG tab shows the same lines the canvas drew', () => {
  const svg = demo.getSvg();
  const lines = parseSVGLines(svg);
  const layout = demo.getLayout();
  assert.equal(lines.length, layout.segments.length);
  for (let i = 0; i < lines.length; i += 1) {
    assert.equal(lines[i].hidden, layout.segments[i].hidden);
    assert.ok(Math.abs(lines[i].x1 - layout.segments[i].start.x) < 0.01);
    assert.ok(Math.abs(lines[i].y1 - layout.segments[i].start.y) < 0.01);
  }
});

test('rotating the view re-solves visibility but keeps the model intact', () => {
  demo.setView(0, 0);
  const side = demo.getLayout();
  demo.setView(35, 25);
  const iso = demo.getLayout();
  assert.notDeepEqual(side.segments.map((s) => s.start.x), iso.segments.map((s) => s.start.x));
  assert.equal(errors.length, 0);
});

test('two identical views produce byte-identical SVG through the UI', () => {
  demo.setView(42, 17);
  const first = demo.getSvg();
  demo.setView(120, -20);
  demo.setView(42, 17);
  assert.equal(demo.getSvg(), first);
});

test('the occlusion sample exposes a split bar edge in the UI', () => {
  demo.setModel('occlusion');
  demo.setView(90, 0);
  const layout = demo.getLayout();
  const barPieces = new Map();
  for (const segment of layout.segments) {
    if (!segment.groups?.includes('bar')) continue;
    const list = barPieces.get(segment.edge) ?? [];
    list.push(segment);
    barPieces.set(segment.edge, list);
  }
  const patterns = [...barPieces.values()]
    .filter((pieces) => pieces.length >= 3)
    // Layout order is paint order; sort back into parameter order to read the
    // visibility pattern along the edge.
    .map((pieces) => [...pieces].sort((a, b) => a.t0 - b.t0).map((p) => (p.hidden ? 'H' : 'V')).join(''));
  assert.ok(patterns.includes('VHV') || patterns.includes('HVH'), `expected a split bar edge, saw ${patterns}`);
  assert.match(dom.document.querySelector('#stats').textContent, /遮挡 \d+ 段/);
});

test('toggling hidden lines removes dashed segments without moving visible ones', () => {
  demo.setModel('plate');
  const withHidden = demo.getLayout().segments.filter((s) => !s.hidden);
  const checkbox = dom.document.querySelector('#show-hidden');
  checkbox.checked = false;
  checkbox.dispatch('change');
  const withoutHidden = demo.getLayout().segments;
  assert.ok(withoutHidden.every((s) => !s.hidden));
  assert.deepEqual(
    withoutHidden.map((s) => [s.start.x, s.start.y, s.end.x, s.end.y]),
    withHidden.map((s) => [s.start.x, s.start.y, s.end.x, s.end.y]),
  );
  checkbox.checked = true;
  checkbox.dispatch('change');
});

test('triangulation toggle changes the visible line set intentionally', () => {
  demo.setModel('step');
  const before = demo.getLayout().segments.length;
  const checkbox = dom.document.querySelector('#show-triangulation');
  checkbox.checked = true;
  checkbox.dispatch('change');
  const after = demo.getLayout().segments.length;
  assert.ok(after > before, 'showing coplanar seams must add lines');
  checkbox.checked = false;
  checkbox.dispatch('change');
  assert.equal(demo.getLayout().segments.length, before);
});

test('layer toggles remove only their own line class', () => {
  for (const [layer, kind] of [['silhouette', 'silhouette'], ['crease', 'crease']]) {
    demo.setModel('plate');
    const checkbox = dom.document.querySelector(`#layer-${layer}`);
    checkbox.checked = false;
    checkbox.dispatch('change');
    const layout = demo.getLayout();
    assert.equal(layout.segments.some((s) => s.kind === kind), false, `${layer} layer must disappear`);
    assert.ok(layout.segments.length > 0, 'other layers must stay');
    checkbox.checked = true;
    checkbox.dispatch('change');
  }
});

test('self-check panel lists passing checks', () => {
  const badge = dom.document.querySelector('#check-badge');
  assert.equal(badge.textContent, '全部通过');
  const rows = dom.document.querySelector('#check-list').children;
  assert.ok(rows.length >= 6);
  assert.ok(rows.every((row) => row.children[0].textContent === '✓'));
});

test('view presets update the camera readout', () => {
  demo.setModel('step');
  const top = dom.document.querySelectorAll('[data-view]').find((button) => button.dataset.view === 'top');
  top.dispatch('click');
  assert.match(dom.document.querySelector('#camera-info').textContent, /仰角 89°/);
});

test('import errors surface instead of crashing', async () => {
  const input = dom.document.querySelector('#file');
  const badFile = {
    name: 'broken.json',
    text: async () => '{not json',
    arrayBuffer: async () => new ArrayBuffer(0),
  };
  await input.listeners.get('change')[0]({ target: { files: [badFile], value: '' } });
  const error = dom.document.querySelector('#error');
  assert.equal(error.hidden, false);
  assert.match(error.textContent, /broken\.json/);
});
