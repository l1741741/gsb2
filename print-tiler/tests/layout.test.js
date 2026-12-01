import test from 'node:test';
import assert from 'node:assert/strict';
import { computeLayout } from '../src/layout.js';

const base = {
  imageWidth: 1153,
  imageHeight: 721,
  mural: { width: 800, height: 500 },
  paper: { width: 210, height: 297 },
  printable: { width: 200, height: 287 },
  overlap: 20,
  markBand: 8,
};

test('保持宽高比：比例不符时等比收缩而非拉伸', () => {
  // 图像比例 1153/721 ≈ 1.599，请求 800×400（比例 2.0）→ 按高度收缩。
  const layout = computeLayout({ ...base, mural: { width: 800, height: 400 } });
  const aspect = layout.image.width / layout.image.height;
  assert.ok(Math.abs(layout.mural.width / layout.mural.height - aspect) < 1e-9);
  assert.equal(layout.fitMode, 'fit-height');
  assert.ok(layout.mural.height <= 400 + 1e-9);
});

test('只给一个成品尺寸时按图像比例推导另一维', () => {
  const layout = computeLayout({ ...base, mural: { width: 800 } });
  assert.equal(layout.fitMode, 'width-derived-height');
  assert.ok(Math.abs(layout.mural.height - 800 / (1153 / 721)) < 1e-6);
});

test('横竖纸张方向交换纸张宽高且网格结果可直接比较', () => {
  const portrait = computeLayout({ ...base, orientation: 'portrait' });
  const landscape = computeLayout({ ...base, orientation: 'landscape' });
  assert.equal(portrait.paper.width, 210);
  assert.equal(portrait.paper.height, 297);
  assert.equal(landscape.paper.width, 297);
  assert.equal(landscape.paper.height, 210);
  // 壁画物理尺寸与比例不受方向影响。
  assert.deepEqual(portrait.mural, landscape.mural);
  assert.equal(portrait.scalePxPerMm, landscape.scalePxPerMm);
  // 横向纸张内容框更宽 → 列数更少。
  assert.ok(landscape.gridX.count <= portrait.gridX.count);
});

test('统一缩放比例：全幅只有一个 px/mm，宽高亚像素差异被报告而非拉伸', () => {
  const layout = computeLayout(base);
  const expectedX = 1153 / layout.mural.width;
  const expectedY = 721 / layout.mural.height;
  // 单一比例以宽度方向为准并用于所有跨页映射。
  assert.ok(Math.abs(layout.scalePxPerMm - expectedX) < 1e-12);
  // 高度方向的理想比例差异只在亚像素级（离散像素所致），且被记录进残差。
  assert.ok(Math.abs(layout.scalePxPerMm - expectedY) / expectedY < 1 / Math.min(1153, 721));
  assert.ok(layout.residuals.scaleRelativeDiff !== undefined);
});

test('每页裁剪矩形并集覆盖整幅源图且无空洞', () => {
  const layout = computeLayout(base);
  const covered = new Uint8Array(layout.image.width * layout.image.height);
  for (const page of layout.pages) {
    for (let y = page.crop.y.start; y < page.crop.y.end; y += 1) {
      for (let x = page.crop.x.start; x < page.crop.x.end; x += 1) {
        covered[y * layout.image.width + x] = 1;
      }
    }
  }
  let uncovered = 0;
  for (const v of covered) if (!v) uncovered += 1;
  assert.equal(uncovered, 0);
});

test('相邻页裁剪区在像素空间确实重叠且共享同一绝对坐标', () => {
  const layout = computeLayout(base);
  assert.ok(layout.overlapX.length >= 1);
  for (const rec of layout.overlapX) {
    assert.ok(rec.mural.size > 0);
    // A 页重叠起点与 B 页壁画起点是同一个像素索引。
    const pageA = layout.pages[rec.from];
    assert.equal(pageA.crop.x.start + rec.inFrom.start, rec.mural.start);
    assert.equal(rec.mural.start, layout.pages[rec.to].crop.x.start);
  }
});

test('短边页被显式标记', () => {
  const layout = computeLayout(base);
  const lastCol = layout.gridX.count - 1;
  const lastRow = layout.gridY.count - 1;
  const corner = layout.pages.find((p) => p.col === lastCol && p.row === lastRow);
  assert.equal(corner.shortX || corner.shortY, true);
});

test('参数校验：重叠过大、可打印区超纸、缺尺寸都报错', () => {
  assert.throws(() => computeLayout({ ...base, overlap: 500 }), /重叠/);
  assert.throws(
    () => computeLayout({ ...base, printable: { width: 999, height: 287 } }),
    /可打印区域/,
  );
  assert.throws(() => computeLayout({ ...base, mural: {} }), /至少/);
  assert.throws(() => computeLayout({ ...base, orientation: 'sideways' }), /orientation/);
});

test('取整残差被报告且不超过 1px', () => {
  const layout = computeLayout(base);
  assert.ok(Math.abs(layout.residuals.widthPx) <= 1);
  assert.ok(Math.abs(layout.residuals.heightPx) <= 1);
});
