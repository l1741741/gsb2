import test from 'node:test';
import assert from 'node:assert/strict';
import { coverage, classify, protectionWeights, validateRegionMask, applyRegions } from '../src/mask.js';

function imageFromAlpha(width, height, alphaAt) {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const p = (y * width + x) * 4;
      data[p] = 20;
      data[p + 1] = 20;
      data[p + 2] = 20;
      data[p + 3] = Math.round(alphaAt(x, y) * 255);
    }
  }
  return { width, height, data };
}

test('coverage reads alpha only, ignoring colour', () => {
  const image = imageFromAlpha(3, 1, (x) => x / 2);
  const cover = coverage(image.data, 3, 1);
  assert.equal(cover[0], 0);
  assert.ok(Math.abs(cover[1] - 0.5) < 1e-2);
  assert.equal(cover[2], 1);
});

test('a 1 px hard line is a core; a wide smooth ramp is soft', () => {
  // Hard line: column 20 is opaque, everything else empty.
  const hard = imageFromAlpha(40, 40, (x) => (x === 20 ? 1 : 0));
  const hardCover = coverage(hard.data, 40, 40);
  const hardResult = classify(hardCover, 40, 40);
  assert.ok(hardResult.core[20 * 40 + 20], 'hard line column should be core');
  assert.equal(hardResult.soft[10 * 40 + 20], 0, 'empty background is neither core nor soft');

  // Soft band: gaussian-ish ramp over 20 px.
  const soft = imageFromAlpha(60, 60, (x) => Math.exp(-((x - 30) ** 2) / (2 * 9 ** 2)) * 0.6);
  const softCover = coverage(soft.data, 60, 60);
  const softResult = classify(softCover, 60, 60);
  const softCount = softResult.soft.reduce((sum, v) => sum + v, 0);
  const coreCount = softResult.core.reduce((sum, v) => sum + v, 0);
  assert.ok(softCount > coreCount * 4, `soft pixels ${softCount} should dominate cores ${coreCount}`);
  assert.equal(softResult.core[30 * 60 + 30], 0, 'the centre of a smooth band is not a hard core');
});

test('protection weights are 1 on cores, 0 far from them, and 0 on non-ink', () => {
  const width = 40;
  const height = 40;
  const lines = imageFromAlpha(width, height, (x, y) => (x === 20 && y > 4 && y < 36 ? 1 : 0));
  const cover = coverage(lines.data, width, height);
  const { weights, core, ink } = protectionWeights(cover, width, height, { supportRadius: 2 });
  assert.equal(weights[20 * width + 20], 1);
  assert.equal(core[20 * width + 20], 1);
  assert.equal(weights[2 * width + 20], 0);
  assert.equal(ink[2 * width + 20], 0);
  // Pixels one step off the line are empty, so they carry no weight; the
  // feather only applies to ink that is adjacent to a core.
  assert.equal(weights[20 * width + 21], 0);

  // With a 3 px wide line, the middle pixel is a non-core ink pixel and gets
  // a partial weight through the feather.
  const thick = imageFromAlpha(width, height, (x, y) => (x >= 19 && x <= 21 && y > 4 && y < 36 ? 1 : 0));
  const thickCover = coverage(thick.data, width, height);
  const thickWeights = protectionWeights(thickCover, width, height, { supportRadius: 2 });
  assert.ok(thickWeights.weights[20 * width + 20] >= 0.99);
});

test('region masks validate, clip, and support normalised units', () => {
  const mask = {
    protect: [
      { x: 10, y: 10, width: 20, height: 30 },
      { x: -5, y: -5, width: 15, height: 15, label: 'clipped' },
      { x: 500, y: 500, width: 10, height: 10, label: 'outside' },
    ],
    ignore: [{ x: 0.1, y: 0.1, width: 0.1, height: 0.1, unit: 'normalized', label: 'norm' }],
  };
  const result = validateRegionMask(mask, 100, 80);
  assert.equal(result.protect.length, 2);
  assert.deepEqual(result.protect[0], { x: 10, y: 10, width: 20, height: 30, label: undefined });
  assert.deepEqual(result.protect[1], { x: 0, y: 0, width: 10, height: 10, label: 'clipped' });
  assert.equal(result.dropped.length, 1);
  assert.deepEqual(result.ignore[0], { x: 10, y: 8, width: 10, height: 8, label: 'norm' });
});

test('invalid region shapes fail loudly', () => {
  assert.throws(() => validateRegionMask({ protect: [{ x: 1, y: 2, width: -3, height: 4 }] }, 10, 10), /positive/);
  assert.throws(() => validateRegionMask({ protect: [{ x: 'a', y: 2, width: 3, height: 4 }] }, 10, 10), /finite/);
  assert.throws(() => validateRegionMask({ protect: [{ x: 1, y: 2, width: 3, height: 4, unit: 'em' }] }, 10, 10), /unit/);
  assert.throws(() => validateRegionMask({ protect: 'nope' }, 10, 10), /array/);
});

test('ignore regions win over protect regions', () => {
  const width = 10;
  const height = 10;
  const weights = new Float32Array(width * height).fill(0.5);
  const merged = applyRegions(weights, width, height, {
    protect: [{ x: 2, y: 2, width: 4, height: 4 }],
    ignore: [{ x: 3, y: 3, width: 2, height: 2 }],
  });
  assert.equal(merged.weights[2 * width + 2], 1);
  assert.equal(merged.weights[3 * width + 3], 0);
  assert.equal(merged.origin[2 * width + 2], 1);
  assert.equal(merged.origin[3 * width + 3], 2);
});
