import test from 'node:test';
import assert from 'node:assert/strict';
import { computeLayout } from '../src/layout.js';
import { axisGrid } from '../src/geometry.js';

const base = {
  imageWidth: 321,
  imageHeight: 201,
  mural: { width: 400, height: 250 },
  paper: { width: 210, height: 297 },
  printable: { width: 200, height: 287 },
  overlap: 20,
  markBand: 8,
};

test('零重叠：相邻页裁剪区恰好相接、无重叠像素', () => {
  const layout = computeLayout({ ...base, overlap: 0 });
  assert.equal(layout.gridX.step, layout.tileLimit.width);
  for (const rec of layout.overlapX) {
    assert.equal(rec.mural.size, 0);
  }
  // 页与页的裁剪起点恰好等于上一页结束点。
  for (let i = 0; i < layout.gridX.pages.length - 1; i += 1) {
    const a = layout.pages[i].crop.x;
    const b = layout.pages[i + 1].crop.x;
    assert.equal(a.end, b.start);
  }
});

test('壁画小于单页内容框：单页且无接缝', () => {
  const layout = computeLayout({
    ...base,
    mural: { width: 100, height: 80 },
  });
  assert.equal(layout.pageCount, 1);
  assert.equal(layout.gridX.seams.length, 0);
  assert.equal(layout.gridY.seams.length, 0);
  assert.equal(layout.pages[0].crop.x.size, 321);
  assert.equal(layout.pages[0].crop.y.size, 201);
});

test('自定义可打印区生效且内容框不越界', () => {
  const layout = computeLayout({
    ...base,
    printable: { width: 180, height: 260 },
  });
  assert.equal(layout.printable.width, 180);
  for (const page of layout.pages) {
    assert.ok(page.contentBox.x + page.contentBox.width <= layout.printable.width);
    assert.ok(page.contentBox.y + page.contentBox.height <= layout.printable.height);
  }
});

test('重叠量在每个轴上的所有接缝都严格相等（含末道缝）', () => {
  const grid = axisGrid(733.7, 184, 15.5);
  for (let i = 0; i < grid.pages.length - 1; i += 1) {
    const a = grid.pages[i];
    const b = grid.pages[i + 1];
    const overlap = a.start + a.span - b.start;
    assert.ok(Math.abs(overlap - 15.5) < 1e-6, `缝 ${i} 重叠 ${overlap} ≠ 15.5`);
  }
});

test('所有页并集连续覆盖，页间无间隙', () => {
  const layout = computeLayout({ ...base, overlap: 12 });
  const xs = layout.gridX.pages.map((p) => p.start);
  for (let i = 1; i < xs.length; i += 1) {
    assert.ok(xs[i] <= layout.gridX.pages[i - 1].start + layout.gridX.pages[i - 1].span);
  }
  const last = layout.gridX.pages.at(-1);
  assert.ok(Math.abs(last.start + last.span - layout.mural.width) < 1e-6);
});

test('非正参数被拒绝', () => {
  assert.throws(() => computeLayout({ ...base, overlap: -1 }), /overlap/);
  assert.throws(() => computeLayout({ ...base, markBand: -5 }), /markBand/);
  assert.throws(() => axisGrid(0, 100, 10), /total/);
});