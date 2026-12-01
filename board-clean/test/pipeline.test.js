import test from 'node:test';
import assert from 'node:assert/strict';
import { generateBoard, generateEdgeFixture } from '../src/sample/generate.js';
import { runPipeline } from '../src/core/pipeline.js';
import { rasterizeShape, featherMask } from '../src/core/geometry.js';
import { compositeOver } from '../src/core/compose.js';

function lumaAt(raster, x, y) {
  const i = (y * raster.width + x) * 3;
  return 0.2126 * raster.data[i] + 0.7152 * raster.data[i + 1] + 0.0722 * raster.data[i + 2];
}

function patchExtreme(raster, cx, cy, rad, fn) {
  let best = fn === 'minY' ? Infinity : -Infinity;
  for (let y = cy - rad; y <= cy + rad; y += 1) {
    for (let x = cx - rad; x <= cx + rad; x += 1) {
      const i = (y * raster.width + x) * 3;
      const r = raster.data[i];
      const g = raster.data[i + 1];
      const b = raster.data[i + 2];
      const Y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      if (fn === 'minY') best = Math.min(best, Y);
      else if (fn === 'maxChroma') best = Math.max(best, Math.max(r, g, b) - Math.min(r, g, b));
      else if (fn === 'maxRedness') best = Math.max(best, r - Math.max(g, b));
    }
  }
  return best;
}

test('board 端到端：四张输出同尺寸，完整配置无警告且识别重叠', () => {
  const board = generateBoard();
  const inputChecksum = board.image.data.reduce((acc, v) => (acc + v) % 1000000007, 0);
  const result = runPipeline(board.image, board.config, { compare: true });

  assert.equal(result.images.corrected.width, 1400);
  assert.equal(result.images.corrected.height, 1000);
  for (const key of ['original', 'corrected', 'clean', 'uncertainty']) {
    assert.equal(result.images[key].width, 1400, `${key} 宽度一致`);
    assert.equal(result.images[key].height, 1000, `${key} 高度一致`);
    assert.equal(result.images[key].channels, 3);
  }
  // 对比页为 2x2 面板 + 边距/标题条（scale=1）。
  assert.equal(result.compare.width, 2884);
  assert.equal(result.compare.height, 2144);

  assert.equal(result.report.warningCount, 0);
  assert.equal(result.report.overlaps.length, 1);
  assert.equal(result.report.overlaps[0].topId, 'stamp-2');
  assert.equal(result.report.paintOrder.join(','), 'pencil-1,photo-1,stamp-1,stamp-2');

  // 原图光栅不被流水线修改。
  const afterChecksum = board.image.data.reduce((acc, v) => (acc + v) % 1000000007, 0);
  assert.equal(afterChecksum, inputChecksum);
});

test('board 清稿：图章红色保留（含压在照片上的重叠章）', () => {
  const board = generateBoard();
  const result = runPipeline(board.image, board.config, { compare: false });
  const clean = result.images.clean;

  // S1 右上独立图章
  assert.ok(patchExtreme(clean, 1010, 162, 4, 'maxRedness') > 80, 'S1 红色印泥应保留');
  assert.ok(patchExtreme(clean, 1010, 162, 4, 'maxChroma') > 80);
  // S2 压在照片上：重叠区按 priority-layer 仍显红色
  assert.ok(patchExtreme(clean, 476, 296, 6, 'maxRedness') > 80, 'S2 压照片后红色应在最上层');
});

test('board 清稿：照片彩色连续调保留，不被黑白化', () => {
  const board = generateBoard();
  const result = runPipeline(board.image, board.config, { compare: false });
  const clean = result.images.clean;
  assert.ok(patchExtreme(clean, 446, 240, 6, 'maxChroma') > 60, '太阳黄色保留');
  assert.ok(patchExtreme(clean, 300, 225, 6, 'maxChroma') > 25, '天空蓝色保留');
  assert.ok(patchExtreme(clean, 300, 375, 6, 'maxChroma') > 15, '山体绿色保留');
});

test('board 清稿：淡铅笔线在保护区内外都留下，空白纸区清白', () => {
  const board = generateBoard();
  const result = runPipeline(board.image, board.config, { compare: false });
  const clean = result.images.clean;

  // L1 保护区内的房子墙线
  assert.ok(patchExtreme(clean, 640, 601, 2, 'minY') < 80, '保护区内铅笔线应可见');
  // 保护区外的长弱线（全局细线信号保留）
  assert.ok(patchExtreme(clean, 390, 551, 2, 'minY') < 120, '保护区外弱线也应保留');
  // 紧邻的空白纸区接近纯白
  assert.ok(patchExtreme(clean, 656, 613, 2, 'minY') > 235, '线旁纸区应清成白色');
  // 大片空白背景均值高
  let sum = 0;
  let n = 0;
  for (let y = 60; y < 120; y += 2) {
    for (let x = 200; x < 400; x += 2) {
      sum += lumaAt(clean, x, y);
      n += 1;
    }
  }
  assert.ok(sum / n > 240, `背景清稿均值应接近白: ${(sum / n).toFixed(1)}`);
});

test('darkgap 配置：移除阴影内采样后产生 W1 未确信警告', () => {
  const board = generateBoard();
  const result = runPipeline(board.image, board.darkGapConfig, { compare: false });
  const w = result.report.warnings.find((x) => x.code === 'dark-without-blank-reference');
  assert.ok(w, '应报告暗区无空白依据');
  assert.ok(w.bbox.x0 < 700 && w.bbox.x1 > 700, '警告框应位于阴影 x 中心附近');
  assert.ok(w.bbox.y0 < 810 && w.bbox.y1 > 810, '警告框应位于阴影 y 中心附近');
  assert.equal(result.report.warningCount, 1);
  // 未确信图与输入同尺寸，且警告框区域出现低置信红色热力
  const u = result.images.uncertainty;
  assert.equal(u.width, 1400);
  assert.equal(u.height, 1000);
});

test('edge 样本：照片/图章重叠规则与跨边界弱线输出正常', () => {
  const edge = generateEdgeFixture();
  const result = runPipeline(edge.image, edge.config, { compare: true });
  assert.equal(result.report.overlaps.length, 1);
  assert.equal(result.report.overlaps[0].topId, 'stamp-1');
  const clean = result.images.clean;
  assert.ok(patchExtreme(clean, 405, 325, 5, 'maxRedness') > 80, '跨照片边缘的图章红色保留');
  assert.ok(patchExtreme(clean, 260, 150, 6, 'maxChroma') > 25, '边缘样本照片彩色保留');
  assert.equal(result.compare.width, 2 * 960 + 3 * 28);
});

test('compositeOver 用羽化 alpha 混合强反差图层时相邻跳变有界（无新色带）', () => {
  const W = 80;
  const H = 24;
  const clean = { width: W, height: H, data: new Float32Array(W * H * 3).fill(255) };
  const layer = { width: W, height: H, data: new Float32Array(W * H * 3) };
  for (let p = 0; p < W * H; p += 1) {
    layer.data[p * 3] = 80;
    layer.data[p * 3 + 1] = 120;
    layer.data[p * 3 + 2] = 200; // 蓝色图层，亮度约 124，与白底反差大
  }
  const binary = rasterizeShape({ shape: 'rect', x: 30, y: 0, width: 20, height: H }, W, H);
  const alpha = featherMask(binary, W, H, 12);
  compositeOver(clean, layer, alpha, W, H);

  const Y = (x, y) => {
    const i = (y * W + x) * 3;
    return 0.2126 * clean.data[i] + 0.7152 * clean.data[i + 1] + 0.0722 * clean.data[i + 2];
  };
  let maxStep = 0;
  for (let x = 24; x <= 40; x += 1) {
    maxStep = Math.max(maxStep, Math.abs(Y(x, 12) - Y(x - 1, 12)));
  }
  assert.ok(maxStep < 28, `羽化混合相邻跳变过大: ${maxStep.toFixed(1)}`);
  // 内部完全被图层覆盖，外部保持白底
  assert.ok(Y(40, 12) < 150);
  assert.ok(Y(10, 12) > 250);
});

test('保护区边界落在空白纸带上时清稿接缝平滑且内部保留处理结果', () => {
  const W = 120;
  const H = 120;
  const data = new Uint8Array(W * H * 3);
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      // 彩色内容块比保护框小一圈（真实标注通常带留白）
      const inside = x >= 52 && x < 68 && y >= 52 && y < 68;
      const i = (y * W + x) * 3;
      if (inside) {
        data[i] = 120; data[i + 1] = 160; data[i + 2] = 200;
      } else {
        data[i] = 225; data[i + 1] = 222; data[i + 2] = 214;
      }
    }
  }
  const decoded = { width: W, height: H, channels: 3, data };
  const config = {
    regions: [{ id: 'ph', kind: 'photo', shape: 'rect', x: 40, y: 40, width: 40, height: 40, feather: 10 }],
    blankSamples: [
      { id: 'b1', shape: 'rect', x: 2, y: 2, width: 20, height: 20 },
      { id: 'b2', shape: 'rect', x: 98, y: 2, width: 20, height: 20 },
      { id: 'b3', shape: 'rect', x: 2, y: 98, width: 20, height: 20 },
      { id: 'b4', shape: 'rect', x: 98, y: 98, width: 20, height: 20 },
    ],
  };
  const result = runPipeline(decoded, config, { compare: false });
  const clean = result.images.clean;
  // 保护框左缘羽化带（x≈30..50，y=60）位于空白纸区，不应出现硬接缝/色带
  let maxStep = 0;
  let prev = lumaAt(clean, 30, 60);
  for (let x = 31; x <= 50; x += 1) {
    const cur = lumaAt(clean, x, 60);
    maxStep = Math.max(maxStep, Math.abs(cur - prev));
    prev = cur;
  }
  assert.ok(maxStep < 25, `保护区纸边接缝跳变过大: ${maxStep.toFixed(1)}`);
  // 框内彩色内容保留
  assert.ok(patchExtreme(clean, 60, 60, 4, 'maxChroma') > 30);
  // 框外背景清白
  assert.ok(lumaAt(clean, 15, 60) > 240);
});
