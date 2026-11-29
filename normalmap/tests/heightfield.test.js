import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeHeightfield, encodeGrayHeightfield, luma, DEFAULT_ALPHA_THRESHOLD } from '../src/heightfield.js';

function image(width, height, pixels) {
  // pixels: [[r,g,b,a], ...] 行优先
  const rgba = new Uint8ClampedArray(width * height * 4);
  pixels.forEach((pixel, i) => rgba.set(pixel, i * 4));
  return { width, height, rgba };
}

test('亮度按 Rec.709 权重计算并线性映射到高度范围', () => {
  const img = image(2, 1, [
    [0, 0, 0, 255],
    [255, 255, 255, 255],
  ]);
  const field = decodeHeightfield(img, { heightRange: [2, 14] });
  assert.equal(field.values[0], 2);
  assert.equal(field.values[1], 14);
  assert.deepEqual(Array.from(field.valid), [1, 1]);

  const colored = image(1, 1, [[255, 0, 0, 255]]);
  const redField = decodeHeightfield(colored, { heightRange: [0, 100] });
  // 高度存于 Float32Array，容差按 Float32 精度给出。
  assert.ok(Math.abs(redField.values[0] - (luma(255, 0, 0) / 255) * 100) < 1e-5);
});

test('Alpha 低于阈值的像素标记为无数据点且高度占位为 0', () => {
  const img = image(3, 1, [
    [10, 10, 10, 255],
    [200, 200, 200, DEFAULT_ALPHA_THRESHOLD - 1],
    [200, 200, 200, DEFAULT_ALPHA_THRESHOLD],
  ]);
  const field = decodeHeightfield(img, { heightRange: [0, 10] });
  assert.deepEqual(Array.from(field.valid), [1, 0, 1]);
  assert.equal(field.values[1], 0);
  assert.ok(field.values[2] > 0);
});

test('透明像素的 RGB 再亮也不会变成高度数据', () => {
  const img = image(2, 1, [
    [255, 255, 255, 0],
    [0, 0, 0, 255],
  ]);
  const field = decodeHeightfield(img, { heightRange: [0, 10] });
  assert.equal(field.valid[0], 0);
  assert.equal(field.values[1], 0);
});

test('全部无数据时抛错；非法高度范围被拒绝', () => {
  const img = image(1, 2, [[0, 0, 0, 0], [0, 0, 0, 0]]);
  assert.throws(() => decodeHeightfield(img, { heightRange: [0, 1] }), /没有任何有效像素/);
  assert.throws(() => decodeHeightfield(img, { heightRange: [5, 5] }), /max 必须严格大于 min/);
});

test('灰度回编保留高度比例并把无数据格写成 Alpha=0', () => {
  const img = image(2, 1, [
    [0, 0, 0, 255],
    [255, 255, 255, 0],
  ]);
  const field = decodeHeightfield(img, { heightRange: [3, 9] });
  const gray = encodeGrayHeightfield(field);
  assert.deepEqual(Array.from(gray.rgba), [0, 0, 0, 255, 0, 0, 0, 0]);
});
