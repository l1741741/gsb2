import test from 'node:test';
import assert from 'node:assert/strict';
import {
  boxCoverage,
  resolveShrinkOptions,
  shrinkCrop,
} from '../../tools/lineart/shrink.js';
import { maskFromAlpha } from '../../tools/lineart/connectivity.js';

function image(width, height, fill) {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const sample = fill(x, y);
      if (!sample) continue;
      const offset = (y * width + x) * 4;
      data[offset] = sample[0];
      data[offset + 1] = sample[1];
      data[offset + 2] = sample[2];
      data[offset + 3] = sample[3];
    }
  }
  return { width, height, data };
}

function alphaAt(result, x, y) {
  return result.data[(y * result.width + x) * 4 + 3];
}

test('box coverage of a uniform opaque field is uniform', () => {
  const source = new Float32Array(64 * 32).fill(1);
  const box = boxCoverage(source, 64, 32, 25 / 64, 13 / 32);
  assert.equal(box.width, 25);
  assert.equal(box.height, 13);
  for (const value of box.values) assert.ok(Math.abs(value - 1) < 1e-9);
});

test('box coverage conserves total alpha under an odd shrink ratio', () => {
  const width = 101;
  const height = 67;
  const plane = new Float32Array(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      plane[y * width + x] = ((x * 7 + y * 13) % 17) / 17;
    }
  }
  const targetWidth = 41;
  const targetHeight = 27;
  const box = boxCoverage(plane, width, height, targetWidth / width, targetHeight / height);
  let sourceSum = 0;
  for (const value of plane) sourceSum += value;
  let boxSum = 0;
  for (const value of box.values) boxSum += value;
  // Total energy is preserved up to the per-axis rescale factor.
  const expected = sourceSum * (targetWidth / width) * (targetHeight / height);
  assert.ok(Math.abs(boxSum - expected) / expected < 1e-3, `box sum ${boxSum} vs ${expected}`);
});

test('transparent pixels never bleed stored colour into the result', () => {
  // A fully transparent pixel with a bright green backdrop next to a black
  // line: a naive resize would tint the black line green.
  const source = image(8, 4, (x) => (x < 4 ? [0, 255, 0, 0] : [10, 10, 10, 255]));
  const result = shrinkCrop(source, 4, 2);
  for (let i = 0; i < result.data.length; i += 4) {
    if (result.data[i + 3] === 0) continue;
    assert.ok(result.data[i + 1] < 40, `green leaked into an opaque pixel: ${result.data[i + 1]}`);
  }
});

test('every fully transparent output pixel has zero RGB', () => {
  const source = image(30, 20, (x, y) => (x < 12 || y < 6 ? [250, 0, 0, 0] : [0, 0, 0, 200]));
  const result = shrinkCrop(source, 11, 7);
  for (let i = 0; i < result.data.length; i += 4) {
    if (result.data[i + 3] !== 0) continue;
    assert.equal(result.data[i], 0);
    assert.equal(result.data[i + 1], 0);
    assert.equal(result.data[i + 2], 0);
  }
});

test('a soft shadow keeps its gradient instead of becoming a hard edge', () => {
  // Radial alpha ramp with peak 0.3: below inkThreshold, so the line pass must
  // not touch it. Measure the number of distinct alpha values along a row.
  const width = 96;
  const height = 48;
  const source = image(width, height, (x, y) => {
    const distance = Math.hypot((x - width / 2) / 40, (y - height / 2) / 20);
    const alpha = Math.max(0, 1 - distance) * 0.3;
    return alpha > 0 ? [10, 10, 20, Math.round(alpha * 255)] : null;
  });
  const result = shrinkCrop(source, 48, 24);
  const row = Math.floor(result.height / 2);
  const values = new Set();
  for (let x = 0; x < result.width; x += 1) values.add(alphaAt(result, x, row));
  assert.ok(values.size >= 6, `expected a smooth ramp, saw ${values.size} alpha levels`);
  // The line pass must not raise the peak of a shadow-only image.
  let plainPeak = 0;
  let linePeak = 0;
  for (let i = 0; i < result.plain.length; i += 4) {
    plainPeak = Math.max(plainPeak, result.plain[i + 3]);
    linePeak = Math.max(linePeak, result.data[i + 3]);
  }
  assert.ok(linePeak <= plainPeak + 2, `shadow peak raised from ${plainPeak} to ${linePeak}`);
});

test('a sub-pixel line keeps a connected core in line mode but not necessarily in plain mode', () => {
  // One-pixel horizontal stroke downscaled 3x: the plain Kaiser result dips to
  // ~1/3 of the stroke alpha, while the line pass restores the area mean.
  const width = 60;
  const height = 24;
  const source = image(width, height, (x, y) => (y === 12 ? [0, 0, 0, 255] : null));
  const result = shrinkCrop(source, 20, 8);
  const row = 4;
  let plainMinimum = 255;
  let lineMinimum = 255;
  for (let x = 0; x < result.width; x += 1) {
    plainMinimum = Math.min(plainMinimum, result.plain[(row * result.width + x) * 4 + 3]);
    lineMinimum = Math.min(lineMinimum, result.data[(row * result.width + x) * 4 + 3]);
  }
  assert.ok(lineMinimum > plainMinimum, `line min ${lineMinimum} should exceed plain min ${plainMinimum}`);
  assert.ok(lineMinimum >= 85, `line core should stay above ~1/3 coverage, got ${lineMinimum}`);
});

test('line mode never adds alpha far from source ink', () => {
  const width = 64;
  const height = 32;
  // Ink only in the left half.
  const source = image(width, height, (x) => (x < 20 ? [0, 0, 0, 255] : null));
  const result = shrinkCrop(source, 32, 16);
  // Right 25% of the output is far from ink: line mode must equal plain mode.
  for (let y = 0; y < result.height; y += 1) {
    for (let x = Math.floor(result.width * 0.8); x < result.width; x += 1) {
      assert.equal(result.data[(y * result.width + x) * 4 + 3],
        result.plain[(y * result.width + x) * 4 + 3],
        `line mode changed a pixel far from ink at ${x},${y}`);
    }
  }
});

test('line mode never darkens or reduces alpha', () => {
  const width = 45;
  const height = 37;
  const source = image(width, height, (x, y) => {
    const alpha = ((x * 11 + y * 7) % 23) / 23;
    return alpha > 0.3 ? [20, 30, 40, Math.round(alpha * 255)] : null;
  });
  const result = shrinkCrop(source, 17, 14);
  for (let i = 0; i < result.plain.length; i += 4) {
    assert.ok(result.data[i + 3] >= result.plain[i + 3],
      `line alpha ${result.data[i + 3]} < plain ${result.plain[i + 3]} at pixel ${i / 4}`);
  }
});

test('ignore regions suppress the line pass; protect regions force it on', () => {
  const width = 48;
  const height = 24;
  // A soft translucent hairline (peak 0.4) below inkThreshold: by default the
  // line pass leaves it alone. Protect is the explicit escape hatch, and
  // ignore suppresses the pass even for solid ink.
  const source = image(width, height, (x, y) => (Math.abs(y - 12) < 0.5
    ? [0, 0, 0, 102] : null));
  const solid = image(width, height, (x, y) => (Math.abs(y - 12) < 0.9 ? [0, 0, 0, 255] : null));
  const ignore = new Uint8Array(width * height).fill(1);

  const defaultSoft = shrinkCrop(source, 16, 8);
  const protectedSoft = shrinkCrop(source, 16, 8, { protect: new Uint8Array(width * height).fill(1) });
  assert.equal(defaultSoft.stats.liftedPixels, 0, 'soft hairline must not be lifted without protection');
  assert.ok(protectedSoft.stats.liftedPixels > 0, 'protect region should enable the line pass');

  const withIgnore = shrinkCrop(solid, 16, 8, { ignore });
  for (let i = 0; i < withIgnore.plain.length; i += 4) {
    assert.equal(withIgnore.data[i + 3], withIgnore.plain[i + 3], 'ignore region must be identical to plain');
  }
  const withoutIgnore = shrinkCrop(solid, 16, 8);
  assert.ok(withoutIgnore.stats.liftedPixels > 0, 'solid hairline should be lifted by default');
});

test('odd target sizes are honoured exactly', () => {
  const source = image(101, 67, (x, y) => (((x + y) & 1) ? [0, 0, 0, 255] : null));
  for (const [width, height] of [[41, 27], [1, 1], [13, 66], [100, 3]]) {
    const result = shrinkCrop(source, width, height);
    assert.equal(result.width, width);
    assert.equal(result.height, height);
    assert.equal(result.data.length, width * height * 4);
  }
});

test('alpha is monotone: line result at least plain result everywhere', () => {
  const source = image(31, 19, (x, y) => {
    const value = (x * 5 + y * 3) % 13;
    return value > 4 ? [1, 2, 3, Math.round((value / 13) * 255)] : null;
  });
  const result = shrinkCrop(source, 12, 9);
  const plainMask = maskFromAlpha(result.plain, 0.35);
  const lineMask = maskFromAlpha(result.data, 0.35);
  for (let i = 0; i < plainMask.length; i += 1) {
    if (plainMask[i]) assert.equal(lineMask[i], 1, `plain mask pixel ${i} missing from line mask`);
  }
});

test('option validation rejects nonsensical values', () => {
  assert.throws(() => resolveShrinkOptions({ lineGain: 3 }), /lineGain/);
  assert.throws(() => resolveShrinkOptions({ inkThreshold: 0 }), /inkThreshold/);
  assert.throws(() => resolveShrinkOptions({ filter: 'lanczos' }), /filter/);
});
