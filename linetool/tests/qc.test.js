import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeConnectivity, labelComponents } from '../src/qc.js';
import { createRaster, setPixel } from '../src/raster.js';
import { downscalePlain, downscalePreserveLines } from '../src/downscale.js';

function diagonalRaster(size) {
  const raster = createRaster(size, size);
  for (let i = 0; i < size; i += 1) setPixel(raster, i, i, 0, 0, 0, 255);
  return raster;
}

test('labelComponents uses 8-connectivity (diagonal counts as connected)', () => {
  const src = diagonalRaster(4);
  const mask = new Uint8Array(16);
  for (let i = 0; i < 4; i += 1) mask[i * 4 + i] = 1;
  const { count } = labelComponents(mask, 4, 4);
  assert.equal(count, 1);
  mask[1 * 4 + 1] = 0; // remove the middle link, splitting the stroke in two
  assert.equal(labelComponents(mask, 4, 4).count, 2);
});

test('a stroke that breaks after downscale is reported with fragments and markers', () => {
  const src = diagonalRaster(8);
  // Target 4x4: the diagonal maps to (0,0),(1,1),(2,2),(3,3); remove (2,2).
  const dst = createRaster(4, 4);
  setPixel(dst, 0, 0, 0, 0, 0, 255);
  setPixel(dst, 1, 1, 0, 0, 0, 255);
  setPixel(dst, 3, 3, 0, 0, 0, 255);
  const qc = analyzeConnectivity(src, dst, { threshold: 16 });
  assert.equal(qc.breaks.length, 1);
  const broken = qc.breaks[0];
  assert.equal(broken.status, 'broken');
  assert.equal(broken.fragments.length, 2);
  assert.deepEqual(broken.sourceBbox, { x0: 0, y0: 0, x1: 8, y1: 8 });
  assert.deepEqual(broken.targetBbox, { x0: 0, y0: 0, x1: 4, y1: 4 });
  assert.ok(qc.markerPixels.some((p) => p.x === 2 && p.y === 2), 'missing link pixel not marked');
});

test('a stroke that vanishes entirely is reported as vanished', () => {
  const src = diagonalRaster(8);
  const dst = createRaster(4, 4);
  const qc = analyzeConnectivity(src, dst, { threshold: 16 });
  assert.equal(qc.breaks.length, 1);
  assert.equal(qc.breaks[0].status, 'vanished');
  assert.equal(qc.summary.vanished, 1);
});

test('strokes already disconnected in the source are not misreported', () => {
  // Two separate short strokes with a real gap between them.
  const src = createRaster(16, 16);
  for (let i = 0; i < 4; i += 1) setPixel(src, 2 + i, 2, 0, 0, 0, 255);
  for (let i = 0; i < 4; i += 1) setPixel(src, 10 + i, 12, 0, 0, 0, 255);
  // Downscale gently so both strokes survive (2x2 -> 1px coverage each).
  const dst = downscalePreserveLines(src, 8, 8);
  const qc = analyzeConnectivity(src, dst, { threshold: 16 });
  assert.equal(qc.summary.componentsChecked, 2);
  assert.equal(qc.breaks.length, 0, `false positives: ${JSON.stringify(qc.breaks)}`);
});

test('ignore regions suppress reporting but keep the component listed', () => {
  const src = diagonalRaster(8);
  const dst = createRaster(4, 4); // would vanish
  const qc = analyzeConnectivity(src, dst, { threshold: 16, ignore: [[0, 0, 8, 8]] });
  assert.equal(qc.breaks.length, 0);
  assert.equal(qc.summary.ignored, 1);
  assert.equal(qc.components[0].ignored, true);
  assert.equal(qc.markerPixels.length, 0);
});

test('minComponentSize skips tiny specks', () => {
  const src = createRaster(8, 8);
  setPixel(src, 3, 3, 0, 0, 0, 255); // 1px component
  const dst = createRaster(4, 4);
  const qc = analyzeConnectivity(src, dst, { threshold: 16, minComponentSize: 2 });
  assert.equal(qc.summary.componentsChecked, 0);
  assert.equal(qc.breaks.length, 0);
});

test('protect regions keep a protected stroke connected through the pipeline', () => {
  // A faint stroke (alpha 40) that plain QA threshold 64 would lose.
  const src = createRaster(32, 32);
  for (let i = 0; i < 32; i += 1) setPixel(src, i, i, 0, 0, 0, 40);
  const unprotected = downscalePreserveLines(src, 8, 8);
  const protectedOut = downscalePreserveLines(src, 8, 8, { protect: [[0, 0, 32, 32]] });
  const qcLost = analyzeConnectivity(src, unprotected, { threshold: 40 });
  const qcKept = analyzeConnectivity(src, protectedOut, { threshold: 40 });
  assert.ok(qcLost.breaks.length > 0, 'faint stroke should be lost without protection');
  assert.equal(qcKept.breaks.length, 0, 'protected stroke should survive');
});

test('plain downscale of a lone 1px stroke triggers QC, preserved does not', () => {
  const src = diagonalRaster(64);
  // Plain area average fades a 1px stroke at 4x shrink to alpha ~64.
  const plain = downscalePlain(src, 16, 16);
  const preserved = downscalePreserveLines(src, 16, 16);
  assert.ok(analyzeConnectivity(src, plain, { threshold: 100 }).breaks.length > 0);
  assert.equal(analyzeConnectivity(src, preserved, { threshold: 100 }).breaks.length, 0);
});
