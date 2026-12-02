import test from 'node:test';
import assert from 'node:assert/strict';
import { resample, resampleScalar, differenceImage } from '../src/resample.js';

function solid(width, height, rgba) {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) data.set(rgba, i * 4);
  return { width, height, data };
}

function withLine(width, height, x, { halfWidth = 0.5, alpha = 1 } = {}) {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let xx = 0; xx < width; xx += 1) {
      const d = Math.abs(xx + 0.5 - x);
      if (d > halfWidth) continue;
      const p = (y * width + xx) * 4;
      data[p] = 0;
      data[p + 1] = 0;
      data[p + 2] = 0;
      data[p + 3] = Math.round(alpha * 255);
    }
  }
  return { width, height, data };
}

test('box downscale preserves total alpha for a flat fully-covered image', () => {
  const image = solid(40, 40, [0, 0, 0, 200]);
  const out = resample(image, 10, 10, { mode: 'box' });
  for (let i = 0; i < 10 * 10; i += 1) assert.equal(out.data[i * 4 + 3], 200);
});

test('box downscale clears RGB on transparent output pixels', () => {
  const image = withLine(40, 40, 20, { halfWidth: 0.5 });
  const out = resample(image, 10, 10, { mode: 'box' });
  for (let p = 0; p < out.data.length; p += 4) {
    if (out.data[p + 3] !== 0) continue;
    assert.equal(out.data[p] | out.data[p + 1] | out.data[p + 2], 0);
  }
});

test('thin-line mode raises a 1 px line that area averaging dilutes', () => {
  const width = 80;
  const height = 80;
  // One-pixel-wide vertical line: over a 4x area average it becomes ~25% alpha.
  const image = withLine(width, height, 40, { halfWidth: 0.5 });
  const weights = new Float32Array(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (Math.abs(x - 40) <= 1) weights[y * width + x] = 1;
    }
  }
  const average = resample(image, 20, 20, { mode: 'box' });
  const line = resample(image, 20, 20, { mode: 'line', weights });
  const midAvg = average.data[((10 * 20) + 10) * 4 + 3];
  const midLine = line.data[((10 * 20) + 10) * 4 + 3];
  assert.ok(midAvg < 120, `average should dilute, got ${midAvg}`);
  assert.ok(midLine > midAvg, `line mode should lift, got ${midLine} vs ${midAvg}`);
  // The empty column far from the line must be identical.
  for (let y = 0; y < 20; y += 1) {
    for (let x = 0; x < 20; x += 1) {
      if (x < 7 || x > 13) {
        const i = (y * 20 + x) * 4 + 3;
        assert.equal(average.data[i], line.data[i], `pixel ${x},${y} should be untouched`);
      }
    }
  }
});

test('line mode leaves a soft-only footprint untouched when no protected pixel exists', () => {
  const width = 40;
  const height = 40;
  // Uniform soft coverage, zero protection weight everywhere.
  const image = solid(width, height, [10, 10, 10, 90]);
  const weights = new Float32Array(width * height);
  const average = resample(image, 10, 10, { mode: 'box' });
  const line = resample(image, 10, 10, { mode: 'line', weights });
  assert.deepEqual(Buffer.from(average.data), Buffer.from(line.data));
});

test('upscaling uses bilinear and does not invent hard edges', () => {
  const image = solid(2, 2, [50, 60, 70, 255]);
  const out = resample(image, 8, 8, { mode: 'box' });
  assert.equal(out.width, 8);
  assert.equal(out.stats.upscaled, true);
  for (let i = 0; i < out.data.length; i += 4) {
    assert.equal(out.data[i], 50);
    assert.equal(out.data[i + 3], 255);
  }
});

test('resampleScalar averages a field consistently with the image path', () => {
  const value = 1;
  const field = new Float32Array(40 * 40).fill(value);
  const out = resampleScalar(field, 40, 40, 10, 10);
  for (const v of out) assert.equal(v, 1);
});

test('difference image marks only changed pixels and reports deltas', () => {
  const a = solid(4, 4, [0, 0, 0, 100]);
  const b = solid(4, 4, [0, 0, 0, 100]);
  b.data[3] = 200; // first pixel gains coverage
  const { image, stats } = differenceImage(a, b, { gain: 4 });
  assert.equal(stats.changedPixels, 1);
  assert.deepEqual(Array.from(image.data.slice(4, 8)), [20, 20, 20, 255], 'unchanged pixel is neutral grey');
  const changed = Array.from(image.data.slice(0, 4));
  assert.ok(changed[0] > 20 && changed[0] > changed[2], 'increased coverage is red-tinted');
  assert.ok(stats.meanAbsAlphaDelta > 0);
});

test('rejects bad output sizes and missing weights in line mode', () => {
  const image = solid(10, 10, [0, 0, 0, 255]);
  assert.throws(() => resample(image, 0, 5), /positive/);
  assert.throws(() => resample(image, 5.5, 5), /positive/);
  assert.throws(() => resample(image, 5, 5, { mode: 'line' }), /weight/);
});
