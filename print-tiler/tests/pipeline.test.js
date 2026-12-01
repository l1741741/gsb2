import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync, inflateSync } from 'node:zlib';
import { computeLayout } from '../src/layout.js';
import {
  renderPlainPage, renderMarkedPage,
  countInkInsideContentBox, countInkOutsidePrintable,
} from '../src/pages.js';
import {
  verifyOverlapPairs, reassembleFromSource, reassemblePlainPages,
  diffRasters, physicalShiftToPx,
} from '../src/reassemble.js';
import { generateSyntheticMural } from '../src/synthetic.js';
import { encodePng, decodePng } from '../src/png.js';
import { Raster } from '../src/raster.js';

const deflate = (b) => new Uint8Array(deflateSync(b));
const inflate = (b) => new Uint8Array(inflateSync(b));

function makeSource() {
  // 测试用小尺寸（仍不整除），保持用例轻快；默认大尺寸留给 CLI 样例。
  const { raster } = generateSyntheticMural({ width: 321, height: 201 });
  return { width: raster.width, height: raster.height, data: raster.data };
}

const config = {
  mural: { width: 800, height: 500 },
  paper: { width: 210, height: 297 },
  printable: { width: 200, height: 287 },
  overlap: 20,
  markBand: 8,
};

test('端到端：无标记页重叠区字节配对，回拼完整覆盖', () => {
  const source = makeSource();
  const layout = computeLayout({
    imageWidth: source.width, imageHeight: source.height, ...config,
  });
  const pages = layout.pages.map((_, i) => renderPlainPage(layout, i, source));

  const overlap = verifyOverlapPairs(layout, pages);
  assert.equal(overlap.pass, true, `重叠区存在 ${overlap.mismatchPixels} 个不一致像素`);
  assert.equal(overlap.maxDelta, 0);

  const sourceBack = reassembleFromSource(layout, source);
  assert.equal(sourceBack.uncoveredPixels, 0);

  const pageBack = reassemblePlainPages(layout, pages);
  assert.equal(pageBack.uncoveredPixels, 0);
  // 页面回拼结果与源图逐像素一致。
  const diff = diffRasters(source, pageBack.raster);
  assert.equal(diff.mismatchPixels, 0);
  assert.equal(diff.maxDelta, 0);
});

test('取整不逐页累积：所有页用同一比例映射，接缝两侧像素索引连续', () => {
  const source = makeSource();
  const layout = computeLayout({
    imageWidth: source.width, imageHeight: source.height, ...config,
  });
  for (const rec of layout.overlapX) {
    for (let row = 0; row < layout.gridY.count; row += 1) {
      const pageA = layout.pages[row * layout.gridX.count + rec.from];
      const pageB = layout.pages[row * layout.gridX.count + rec.to];
      // B 的左边缘像素 = A 中重叠起点像素，对应同一个壁画坐标。
      assert.equal(pageB.crop.x.start, rec.mural.start);
      assert.equal(pageA.crop.x.start + rec.inFrom.start, rec.mural.start);
      // 垂直裁剪范围一致。
      assert.deepEqual(pageA.crop.y, pageB.crop.y);
    }
  }
});

test('带标记页面：内容框逐像素等于源图采样，墨迹零侵入', () => {
  const source = makeSource();
  const layout = computeLayout({
    imageWidth: source.width, imageHeight: source.height, ...config,
  });
  for (let i = 0; i < layout.pages.length; i += 1) {
    const marked = renderMarkedPage(layout, i, source, { markDpi: 150 });
    const dirty = countInkInsideContentBox(layout, i, source, marked, 150);
    assert.equal(dirty, 0, `页 ${layout.pages[i].id} 内容框被标记污染 ${dirty} 像素`);
    const outside = countInkOutsidePrintable(layout, marked, 150);
    assert.equal(outside, 0, `页 ${layout.pages[i].id} 标记侵入硬边距 ${outside} 像素`);
  }
});

test('标记确实画在内容框外（框外存在非白墨迹）', () => {
  const source = makeSource();
  const layout = computeLayout({
    imageWidth: source.width, imageHeight: source.height, ...config,
  });
  const marked = renderMarkedPage(layout, 0, source, { markDpi: 150 });
  assert.ok(marked.countNonWhite(0, 0, marked.width, marked.height) > 0);
});

test('注入物理位移后差异报告能检出错位', () => {
  const source = makeSource();
  const layout = computeLayout({
    imageWidth: source.width, imageHeight: source.height, ...config,
  });
  const pages = layout.pages.map((_, i) => renderPlainPage(layout, i, source));
  const back = reassemblePlainPages(layout, pages).raster;

  const clean = diffRasters(source, back);
  assert.equal(clean.mismatchPixels, 0);

  const shifted = diffRasters(source, back, physicalShiftToPx(layout, 2, 1));
  assert.ok(shifted.mismatchPixels > 0, '2mm 位移必须产生可检测的差异');
  assert.ok(shifted.maxDelta > 0);
});

test('横向纸张同样通过完整回拼校核', () => {
  const source = makeSource();
  const layout = computeLayout({
    imageWidth: source.width, imageHeight: source.height,
    ...config, orientation: 'landscape',
  });
  const pages = layout.pages.map((_, i) => renderPlainPage(layout, i, source));
  const overlap = verifyOverlapPairs(layout, pages);
  assert.equal(overlap.pass, true);
  const back = reassemblePlainPages(layout, pages);
  assert.equal(back.uncoveredPixels, 0);
  assert.equal(diffRasters(source, back.raster).mismatchPixels, 0);
});

test('PNG 编解码往返保持像素不变并写入 DPI', () => {
  const raster = new Raster(33, 17, '#ffffff');
  raster.fillRect(2, 3, 10, 4, '#123456');
  raster.line(0, 0, 32, 16, '#c8102e', 1);
  const bytes = encodePng(raster.data, raster.width, raster.height, { deflate, dpi: 300 });
  const decoded = decodePng(bytes, { inflate });
  assert.equal(decoded.width, 33);
  assert.equal(decoded.height, 17);
  assert.ok(Math.abs(decoded.dpi - 300) < 1.5);
  for (let i = 0; i < raster.data.length; i += 1) {
    assert.equal(decoded.data[i], raster.data[i]);
  }
});

test('PNG 解码器补出 alpha 通道并保持采样值', () => {
  const w = 4;
  const h = 2;
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const i = (y * w + x) * 4;
      rgba[i] = x * 60; rgba[i + 1] = y * 80; rgba[i + 2] = 128; rgba[i + 3] = 255;
    }
  }
  const encoded = encodePng(rgba, w, h, { deflate });
  const decoded = decodePng(encoded, { inflate });
  assert.equal(decoded.data[3], 255);
  assert.equal(decoded.data[0], 0);
  assert.equal(decoded.data[(1 * w + 2) * 4 + 1], 80);
});

test('合成图尺寸不整除且带刻度结构', () => {
  const { raster, meta } = generateSyntheticMural();
  assert.equal(meta.width, 3151);
  assert.equal(meta.height, 1969);
  // 故意选择不整除的像素数。
  assert.notEqual(meta.width % 7, 0);
  assert.notEqual(meta.height % 7, 0);
  assert.ok(raster.countNonWhite(0, 0, raster.width, 20) > 0);
});

test('合成图可用小尺寸显式覆盖以保证测试轻快', () => {
  const { meta } = generateSyntheticMural({ width: 321, height: 201 });
  assert.equal(meta.width, 321);
  assert.equal(meta.height, 201);
});
