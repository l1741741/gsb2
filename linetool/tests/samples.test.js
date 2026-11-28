import test from 'node:test';
import assert from 'node:assert/strict';
import { decodePng, encodePng } from '../src/png.js';
import { getPixel } from '../src/raster.js';
import { edgeHuggingLines, sampleSuite, softEdgeBlob } from '../src/samples.js';

test('sample suite covers even/odd sizes and all required categories', () => {
  const suite = sampleSuite();
  const names = [...suite.keys()];
  for (const required of ['diagonal', 'cross', 'soft-edge', 'edge-touch', 'sheet']) {
    assert.ok(names.some((n) => n.startsWith(required)), `missing ${required} sample`);
  }
  assert.ok(names.some((n) => n.endsWith('64x64')), 'missing even-size sample');
  assert.ok(names.some((n) => n.endsWith('63x65')), 'missing odd-size sample');
  for (const [name, raster] of suite) {
    const [w, h] = name.split('-').pop().split('x').map(Number);
    assert.equal(raster.width, w, name);
    assert.equal(raster.height, h, name);
    assert.equal(raster.data.length, w * h * 4, name);
  }
});

test('soft-edge blob is genuinely semi-transparent with a smooth falloff', () => {
  const blob = softEdgeBlob(64, 64);
  const alphas = new Set();
  for (let i = 3; i < blob.data.length; i += 4) alphas.add(blob.data[i]);
  assert.ok([...alphas].some((a) => a > 0 && a < 200), 'no semi-transparent pixels');
  assert.ok(Math.max(...alphas) <= 200);
  // Center row should be monotonically non-increasing from center outward.
  const cy = 31;
  let prev = 255;
  for (let x = 32; x < 64; x += 1) {
    const a = getPixel(blob, x, cy)[3];
    assert.ok(a <= prev, `alpha increased at x=${x}`);
    prev = a;
  }
});

test('edge-touch sample draws on all four borders', () => {
  const r = edgeHuggingLines(63, 65);
  assert.equal(getPixel(r, 0, 0)[3], 255);
  assert.equal(getPixel(r, 62, 0)[3], 255);
  assert.equal(getPixel(r, 0, 64)[3], 255);
  assert.equal(getPixel(r, 62, 64)[3], 255);
  assert.equal(getPixel(r, 31, 0)[3], 255, 'top border gap');
  assert.equal(getPixel(r, 0, 32)[3], 255, 'left border gap');
});

test('every sample survives a PNG encode/decode round trip', () => {
  for (const [name, raster] of sampleSuite()) {
    const decoded = decodePng(encodePng(raster));
    assert.deepEqual([...decoded.data], [...raster.data], name);
  }
});
