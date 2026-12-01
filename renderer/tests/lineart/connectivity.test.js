import test from 'node:test';
import assert from 'node:assert/strict';
import {
  detectBreaks,
  labelComponents,
  maskFromAlpha,
  resolveConnectivityOptions,
} from '../../tools/lineart/connectivity.js';

// Builds a 0/1 mask of `width` x `height` from per-row runs: rows[y] is an
// array of [start, end) spans.
function maskFromRuns(width, height, rows) {
  const mask = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) {
    const runs = rows[y] ?? [];
    for (const [start, end] of runs) {
      for (let x = start; x < end; x += 1) mask[y * width + x] = 1;
    }
  }
  return mask;
}

function detect(sourceMask, outputMask, sourceWidth, sourceHeight, outputWidth, outputHeight, overrides = {}) {
  const source = labelComponents(sourceMask, sourceWidth, sourceHeight, 8);
  const output = labelComponents(outputMask, outputWidth, outputHeight, 8);
  return detectBreaks({
    sourceLabels: source.labels,
    sourceComponents: source.components,
    outputLabels: output.labels,
    outputComponents: output.components,
    sourceWidth,
    sourceHeight,
    outputWidth,
    outputHeight,
    ignoredMask: overrides.ignoredMask ?? null,
  }, overrides);
}

test('labelComponents separates disconnected regions and reports their extent', () => {
  const mask = new Uint8Array(10 * 5);
  mask[1 * 10 + 1] = 1;
  mask[1 * 10 + 2] = 1;
  mask[3 * 10 + 7] = 1;
  const { labels, components } = labelComponents(mask, 10, 5, 8);
  assert.equal(components.length, 2);
  assert.equal(components[0].pixels, 2);
  assert.deepEqual(
    { minX: components[1].minX, minY: components[1].minY, maxX: components[1].maxX, maxY: components[1].maxY },
    { minX: 7, minY: 3, maxX: 7, maxY: 3 },
  );
  assert.equal(labels[1 * 10 + 1], labels[1 * 10 + 2]);
  assert.notEqual(labels[1 * 10 + 1], labels[3 * 10 + 7]);
});

test('4-connectivity keeps diagonal touches separate; 8-connectivity joins them', () => {
  const mask = new Uint8Array(4 * 4);
  mask[1 * 4 + 1] = 1;
  mask[2 * 4 + 2] = 1;
  assert.equal(labelComponents(mask, 4, 4, 4).components.length, 2);
  assert.equal(labelComponents(mask, 4, 4, 8).components.length, 1);
});

test('a source component that stays one output component is not a break', () => {
  const source = maskFromRuns(40, 4, [[], [[4, 36]], [], []]);
  const output = maskFromRuns(20, 2, [[], [[2, 18]]]);
  const result = detect(source, output, 40, 4, 20, 2);
  assert.equal(result.breaks.length, 0);
});

test('a source component split into two output components is reported', () => {
  const source = maskFromRuns(40, 4, [[], [[4, 36]], [], []]);
  const outputMask = maskFromRuns(20, 2, [[[2, 8], [12, 18]], []]);
  const result = detect(source, outputMask, 40, 4, 20, 2);
  assert.equal(result.breaks.length, 1);
  assert.equal(result.breaks[0].fragments.length, 2);
  assert.deepEqual(result.breaks[0].fragments.map((f) => f.outputPixels).sort((a, b) => a - b), [6, 6]);
});

test('strokes that were already separate in the source are never reported', () => {
  // Two dashes, separate in the source and separate in the output.
  const source = maskFromRuns(40, 4, [[], [[2, 12], [24, 34]], [], []]);
  const output = maskFromRuns(20, 2, [[[1, 5], [12, 16]], []]);
  const result = detect(source, output, 40, 4, 20, 2);
  assert.equal(result.breaks.length, 0, 'already-broken strokes must not be false positives');
  assert.equal(result.brokenSourceLabels.size, 0);
});

test('ignore regions suppress a break inside them', () => {
  const source = maskFromRuns(40, 4, [[], [[4, 36]], [], []]);
  const output = maskFromRuns(20, 2, [[[2, 8], [12, 18]], []]);
  const ignoredMask = new Uint8Array(40 * 4);
  // Ignore the middle of the source line (source x 18..22).
  for (let y = 0; y < 4; y += 1) {
    for (let x = 18; x <= 22; x += 1) ignoredMask[y * 40 + x] = 1;
  }
  const result = detect(source, output, 40, 4, 20, 2, { ignoredMask });
  assert.equal(result.breaks.length, 0, 'breaks inside an ignore region are suppressed');
});

test('fragments that merely touch are not reported as separated breaks', () => {
  // One source bar downscales to two output bars separated by a one-pixel gap.
  // Their bounding boxes are apart, so this IS a genuine break; the test pins
  // the separation rule by contrast with the next case.
  const source = maskFromRuns(20, 20, Array.from({ length: 20 }, () => [[2, 18]]));
  const touching = new Uint8Array(10 * 10);
  for (let x = 1; x < 9; x += 1) touching[4 * 10 + x] = 1;
  // Remove one pixel: a real one-pixel gap, boxes separated.
  touching[4 * 10 + 5] = 0;
  const result = detect(source, touching, 20, 20, 10, 10);
  assert.equal(result.breaks.length, 1);

  // Now a split whose fragments still touch diagonally is one component and
  // must not be reported at all.
  const diagonal = new Uint8Array(10 * 10);
  diagonal[3 * 10 + 3] = 1;
  diagonal[4 * 10 + 4] = 1;
  const diagonalResult = detect(source, diagonal, 20, 20, 10, 10);
  assert.equal(diagonalResult.breaks.length, 0);
});

test('dust below minSourcePixels is ignored', () => {
  const source = new Uint8Array(20 * 4);
  source[1 * 20 + 2] = 1;
  source[1 * 20 + 3] = 1;
  const outputMask = new Uint8Array(10 * 2);
  const result = detect(source, outputMask, 20, 4, 10, 2);
  assert.equal(result.breaks.length, 0);
});

test('connectivity options validate their range', () => {
  assert.throws(() => resolveConnectivityOptions({ alphaThreshold: 0 }), /alphaThreshold/);
  assert.throws(() => resolveConnectivityOptions({ connectivity: 6 }), /4 or 8/);
  assert.throws(() => resolveConnectivityOptions({ minShare: 1 }), /minShare/);
});

test('maskFromAlpha uses the requested threshold', () => {
  const rgba = Uint8Array.from([0, 0, 0, 100, 0, 0, 0, 200, 0, 0, 0, 0]);
  assert.deepEqual([...maskFromAlpha(rgba, 0.5)], [0, 1, 0]);
});
