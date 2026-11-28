import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeLineLikelihood,
  createAlignment,
  downscalePlain,
  downscalePreserveLines,
} from '../src/downscale.js';
import { analyzeConnectivity } from '../src/qc.js';
import { createRaster, getPixel, setPixel } from '../src/raster.js';
import { crossLines, edgeHuggingLines, softEdgeBlob } from '../src/samples.js';

function maxAlpha(raster) {
  let max = 0;
  for (let i = 3; i < raster.data.length; i += 4) max = Math.max(max, raster.data[i]);
  return max;
}

test('alignment rects tile the source plane exactly, for odd/even sizes', () => {
  for (const [sw, sh, tw, th] of [[64, 64, 16, 16], [63, 65, 15, 17], [100, 3, 7, 2]]) {
    const a = createAlignment(sw, sh, tw, th);
    for (let t = 0; t < tw - 1; t += 1) {
      assert.ok(Math.abs(a.targetPixelSourceRect(t, 0).x1 - a.targetPixelSourceRect(t + 1, 0).x0) < 1e-9);
    }
    assert.equal(a.targetPixelSourceRect(0, 0).x0, 0);
    assert.equal(a.targetPixelSourceRect(0, 0).y0, 0);
    assert.equal(a.targetPixelSourceRect(tw - 1, th - 1).x1, sw);
    assert.equal(a.targetPixelSourceRect(tw - 1, th - 1).y1, sh);
    assert.deepEqual(a.targetPixelForSourcePixel(0, 0), { tx: 0, ty: 0 });
    assert.deepEqual(a.targetPixelForSourcePixel(sw - 1, sh - 1), { tx: tw - 1, ty: th - 1 });
  }
});

test('plain downscale keeps invisible RGB junk out of visible pixels', () => {
  // Left half opaque black, right half fully transparent but with red junk RGB.
  const src = createRaster(4, 2);
  for (let y = 0; y < 2; y += 1) {
    for (let x = 0; x < 4; x += 1) {
      if (x < 2) setPixel(src, x, y, 0, 0, 0, 255);
      else setPixel(src, x, y, 255, 0, 0, 0);
    }
  }
  const out = downscalePlain(src, 2, 1);
  assert.deepEqual(getPixel(out, 0, 0), [0, 0, 0, 255]);
  assert.deepEqual(getPixel(out, 1, 0), [0, 0, 0, 0], 'fully transparent output must carry no base color');
});

test('mixed pixel gets the color of the opaque contribution, not the junk', () => {
  const src = createRaster(2, 2);
  setPixel(src, 0, 0, 0, 0, 0, 255);
  setPixel(src, 1, 0, 255, 0, 0, 0);
  setPixel(src, 0, 1, 0, 255, 0, 0);
  setPixel(src, 1, 1, 0, 0, 255, 0);
  const [r, g, b, a] = getPixel(downscalePlain(src, 1, 1), 0, 0);
  assert.equal(a, 64); // 255/4 rounded
  assert.ok(r < 8 && g < 8 && b < 8, `expected near-black, got ${[r, g, b]}`);
});

test('line preservation keeps thin strokes strong where plain average fades them', () => {
  const src = crossLines(64, 64);
  const plain = downscalePlain(src, 12, 12);
  const preserved = downscalePreserveLines(src, 12, 12);
  assert.ok(maxAlpha(plain) <= 120, `plain max alpha ${maxAlpha(plain)} should be faded`);
  assert.ok(maxAlpha(preserved) >= 200, `preserved max alpha ${maxAlpha(preserved)} should stay strong`);
});

test('preserved result stays connected at a QA threshold where plain breaks', () => {
  const src = crossLines(64, 64);
  const plain = downscalePlain(src, 12, 12);
  const preserved = downscalePreserveLines(src, 12, 12);
  const qcPlain = analyzeConnectivity(src, plain, { threshold: 64 });
  const qcPreserved = analyzeConnectivity(src, preserved, { threshold: 64 });
  assert.ok(qcPlain.breaks.length > 0, 'plain downscale should lose the strokes at this threshold');
  assert.equal(qcPreserved.breaks.length, 0, `preserved breaks: ${JSON.stringify(qcPreserved.breaks)}`);
});

test('line preservation does not harden soft semi-transparent shading', () => {
  const src = softEdgeBlob(64, 64);
  const plain = downscalePlain(src, 16, 16);
  const preserved = downscalePreserveLines(src, 16, 16);
  let maxDiff = 0;
  for (let i = 3; i < plain.data.length; i += 4) {
    maxDiff = Math.max(maxDiff, Math.abs(plain.data[i] - preserved.data[i]));
  }
  assert.ok(maxDiff <= 6, `soft blob alpha changed by up to ${maxDiff}`);
  // Smoothness: adjacent-pixel alpha steps must not grow beyond the plain ones.
  const step = (r, x, y) => Math.abs(r.data[(y * r.width + x) * 4 + 3] - r.data[(y * r.width + x + 1) * 4 + 3]);
  for (let y = 0; y < 16; y += 1) {
    for (let x = 0; x < 15; x += 1) {
      assert.ok(step(preserved, x, y) <= step(plain, x, y) + 6, `hardened edge at ${x},${y}`);
    }
  }
});

test('line likelihood is high on thin strokes and near zero on soft shading', () => {
  const lines = computeLineLikelihood(crossLines(64, 64), { radius: 2 });
  assert.ok(Math.max(...lines) > 0.9);
  const blob = computeLineLikelihood(softEdgeBlob(64, 64), { radius: 2 });
  assert.ok(Math.max(...blob) < 0.2, `soft blob likelihood ${Math.max(...blob)} should be low`);
});

test('protect regions force full preservation even on soft shapes', () => {
  const src = softEdgeBlob(64, 64);
  const plain = downscalePlain(src, 16, 16);
  const preserved = downscalePreserveLines(src, 16, 16, { protect: [[24, 24, 16, 16]] });
  // The protected source rect maps to target pixels 6..9 on each axis.
  let boosted = 0;
  for (let y = 6; y < 10; y += 1) {
    for (let x = 6; x < 10; x += 1) {
      const i = (y * 16 + x) * 4 + 3;
      if (preserved.data[i] > plain.data[i]) boosted += 1;
    }
  }
  assert.ok(boosted > 0, 'protected region should be boosted above the plain average');
});

test('odd-size edge-hugging strokes survive on every border', () => {
  const src = edgeHuggingLines(63, 65);
  const preserved = downscalePreserveLines(src, 15, 17);
  const rowAlpha = (y) => {
    let m = 0;
    for (let x = 0; x < 15; x += 1) m = Math.max(m, preserved.data[(y * 15 + x) * 4 + 3]);
    return m;
  };
  const colAlpha = (x) => {
    let m = 0;
    for (let y = 0; y < 17; y += 1) m = Math.max(m, preserved.data[(y * 15 + x) * 4 + 3]);
    return m;
  };
  assert.ok(rowAlpha(0) >= 200, 'top border stroke lost');
  assert.ok(rowAlpha(16) >= 200, 'bottom border stroke lost');
  assert.ok(colAlpha(0) >= 200, 'left border stroke lost');
  assert.ok(colAlpha(14) >= 200, 'right border stroke lost');
});

test('fully transparent areas of preserved output carry RGB 0', () => {
  const src = createRaster(8, 8);
  setPixel(src, 0, 0, 200, 100, 50, 255);
  // Hide junk in the transparent area.
  for (let i = 0; i < src.data.length; i += 4) {
    if (src.data[i + 3] === 0) { src.data[i] = 255; src.data[i + 1] = 0; src.data[i + 2] = 0; }
  }
  const out = downscalePreserveLines(src, 4, 4);
  for (let i = 0; i < out.data.length; i += 4) {
    if (out.data[i + 3] === 0) {
      assert.deepEqual([out.data[i], out.data[i + 1], out.data[i + 2]], [0, 0, 0]);
    }
  }
});
