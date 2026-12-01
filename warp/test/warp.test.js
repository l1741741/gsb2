import test from 'node:test';
import assert from 'node:assert/strict';
import { createImage } from '../src/image.js';
import { createMesh } from '../src/solve.js';
import {
  renderWarp as render, maskToImage, largestUsableRect, MASK_TRUSTED, MASK_INVALID,
} from '../src/warp.js';

function identityMesh(width, height, cols = 4, rows = 3) {
  const mx = new Float64Array((cols + 1) * (rows + 1));
  const my = new Float64Array((cols + 1) * (rows + 1));
  for (let j = 0; j <= rows; j++) {
    for (let i = 0; i <= cols; i++) {
      const id = j * (cols + 1) + i;
      mx[id] = (i / cols) * width;
      my[id] = (j / rows) * height;
    }
  }
  return createMesh(cols, rows, mx, my);
}

test('恒等网格渲染：输出尺寸、alpha 与采样颜色正确', () => {
  const source = createImage(12, 10, [120, 60, 200, 255]);
  const mesh = identityMesh(12, 10);
  const result = render(source, mesh, { width: 12, height: 10 });
  assert.equal(result.width, 12);
  assert.equal(result.height, 10);
  assert.equal(result.stats.total, 120);
  assert.equal(result.stats.invalid, 0);
  for (let i = 0; i < 120; i++) {
    assert.equal(result.image.data[i * 4 + 3], 255);
    assert.ok(Math.abs(result.image.data[i * 4] - 120) <= 1);
  }
});

test('映射到源图之外的像素被标记无效且 alpha=0', () => {
  const source = createImage(8, 8, [10, 20, 30, 255]);
  const mesh = identityMesh(8, 8);
  // 把所有顶点移到源图左上方之外
  for (let i = 0; i < mesh.mx.length; i++) { mesh.mx[i] -= 50; mesh.my[i] -= 50; }
  const result = render(source, mesh, { width: 8, height: 8 });
  assert.ok(result.stats.invalid > 0);
  assert.equal(result.mask[0], MASK_INVALID);
  assert.equal(result.image.data[3], 0);
});

test('折叠单元标记数组传入后对应像素进入 invalidFold', () => {
  const source = createImage(16, 16, [100, 100, 100, 255]);
  const mesh = identityMesh(16, 16, 8, 8);
  const cellFolded = new Uint8Array(8 * 8);
  cellFolded[0] = 1; // 单元 (0,0)
  const result = render(source, mesh, { width: 16, height: 16, cellFolded });
  assert.ok(result.stats.invalidFold > 0);
  assert.equal(result.mask[0], MASK_INVALID);
});

test('掩膜可视化把三级值映射为不同颜色', () => {
  const mask = new Uint8Array([MASK_TRUSTED, 128, MASK_INVALID]);
  const image = maskToImage(mask, 3, 1);
  assert.deepEqual([image.data[0], image.data[1], image.data[2]], [255, 255, 255]);
  assert.equal(image.data[4], 255); // 琥珀 R
  assert.equal(image.data[5], 190); // 琥珀 G
  assert.equal(image.data[8 + 3], 255); // 无效不透明
});

test('largestUsableRect 找到最大全可用矩形', () => {
  const width = 4;
  const mask = new Uint8Array(4 * 3);
  // 全部可用
  mask.fill(255);
  let rect = largestUsableRect(mask, width, 3, (v) => v > 0);
  assert.deepEqual([rect.x, rect.y, rect.w, rect.h], [0, 0, 4, 3]);
  // 顶行不可用、下面两行全可用 -> 最大矩形为 4x2，位于 y=1
  mask.fill(0);
  for (let y = 1; y < 3; y++) for (let x = 0; x < 4; x++) mask[y * width + x] = 255;
  rect = largestUsableRect(mask, width, 3, (v) => v > 0);
  assert.deepEqual([rect.x, rect.y, rect.w, rect.h], [0, 1, 4, 2]);
  // 全不可用
  mask.fill(0);
  assert.equal(largestUsableRect(mask, width, 3, (v) => v > 0), null);
});
