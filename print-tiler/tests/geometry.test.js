import test from 'node:test';
import assert from 'node:assert/strict';
import { axisGrid, roundMm, mmToPx, pixelCrop, overlapPixels } from '../src/geometry.js';

test('单页可容纳时直接返回一页且不外推', () => {
  const grid = axisGrid(100, 200, 10);
  assert.equal(grid.count, 1);
  assert.equal(grid.pages[0].span, 100);
  assert.equal(grid.pages[0].start, 0);
  assert.equal(grid.seams.length, 0);
});

test('固定步长分幅：重叠量全幅一致，末页为短边页', () => {
  // 800mm 壁画，页跨 184mm，重叠 20mm → 步长 164。
  const grid = axisGrid(800, 184, 20);
  assert.equal(grid.step, 164);
  // (800-184)/164 = 3.756 → 4 步 → 5 页
  assert.equal(grid.count, 5);
  for (let i = 0; i < 4; i += 1) {
    assert.equal(grid.pages[i].start, roundMm(164 * i));
    assert.equal(grid.pages[i].span, 184);
    assert.equal(grid.pages[i].short, false);
  }
  const last = grid.pages[4];
  assert.equal(last.start, 656); // 起点仍在步长网格 164×4 上
  assert.equal(last.span, 144);  // 短边页，截短到 total
  assert.equal(last.short, true);
  // 末页与前一页的重叠恰好 20mm：前一页区间 [492,676]，末页 [656,800]
  assert.equal(grid.pages[3].start + grid.pages[3].span - last.start, 20);
});

test('接缝位置等于后一页起点，且相邻页重叠等于声明值', () => {
  const grid = axisGrid(500, 271, 20);
  for (let i = 0; i < grid.seams.length; i += 1) {
    const seam = grid.seams[i];
    assert.equal(seam.position, grid.pages[i + 1].start);
    const overlap = grid.pages[i].start + grid.pages[i].span - seam.position;
    assert.ok(Math.abs(overlap - 20) < 1e-6, `接缝 ${i} 重叠 ${overlap} 不等于 20mm`);
  }
});

test('整除场景不多出一页', () => {
  // 总长 500，页跨 260，重叠 20，步长 240：(500-260)/240 = 1 整除 → 2 页
  const grid = axisGrid(500, 260, 20);
  assert.equal(grid.count, 2);
  assert.deepEqual(grid.pages.map((p) => p.start), [0, 240]);
  assert.equal(grid.pages[1].span, 260);
  assert.equal(grid.pages[1].short, false);
});

test('起点全部由绝对乘法得出，不依赖逐页累加', () => {
  const grid = axisGrid(1234.567, 89.1, 7.3);
  const step = 89.1 - 7.3;
  grid.pages.forEach((page, i) => {
    if (i < grid.count - 1) {
      assert.ok(Math.abs(page.start - roundMm(step * i)) < 1e-6);
    }
  });
});

test('重叠量必须小于页跨', () => {
  assert.throws(() => axisGrid(100, 50, 50), /重叠量/);
  assert.throws(() => axisGrid(100, 50, 60), /重叠量/);
});

test('mmToPx 同一物理坐标在任意页上结果一致', () => {
  const scale = 1153 / 800;
  const positions = [0, 164, 328, 492, 616, 800];
  const values = positions.map((mm) => mmToPx(mm, scale));
  // 重复计算必须完全相同（无状态、无累加）。
  positions.forEach((mm, i) => assert.equal(mmToPx(mm, scale), values[i]));
});

test('pixelCrop 在 0 和 total 处对齐图像边缘', () => {
  const totalMm = 800;
  const pixels = 1153;
  const scale = pixels / totalMm;
  const first = pixelCrop(0, 184, totalMm, pixels, scale);
  assert.equal(first.start, 0);
  const last = pixelCrop(616, 184, totalMm, pixels, scale);
  assert.equal(last.end, pixels);
  assert.ok(first.size > 0 && last.size > 0);
});

test('overlapPixels 给出两页各自坐标系中的同一壁画区间', () => {
  const grid = axisGrid(800, 184, 20);
  const pixels = 1153;
  const scale = pixels / 800;
  const records = overlapPixels(grid, 'x', 800, pixels, scale);
  assert.equal(records.length, grid.count - 1);
  for (const rec of records) {
    assert.equal(rec.inFrom.size ?? rec.inFrom.end - rec.inFrom.start,
      rec.inTo.end - rec.inTo.start);
    assert.ok(rec.mural.size > 0);
    // B 页重叠区从它的左边缘开始。
    assert.equal(rec.inTo.start, 0);
  }
});
