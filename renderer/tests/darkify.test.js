import test from 'node:test';
import assert from 'node:assert/strict';
import { convertImage, probePixel } from '../src/darkify.js';
import { relativeLuminance } from '../src/color.js';

function makeImage(width, height, fill = [255, 255, 255, 255]) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    data[i * 4] = fill[0];
    data[i * 4 + 1] = fill[1];
    data[i * 4 + 2] = fill[2];
    data[i * 4 + 3] = fill[3];
  }
  return { width, height, data };
}

function setPixel(image, x, y, rgba) {
  const i = (y * image.width + x) * 4;
  image.data[i] = rgba[0];
  image.data[i + 1] = rgba[1];
  image.data[i + 2] = rgba[2];
  image.data[i + 3] = rgba[3];
}

function pixel(image, x, y) {
  const i = (y * image.width + x) * 4;
  return [image.data[i], image.data[i + 1], image.data[i + 2], image.data[i + 3]];
}

test('文字区：白纸变暗底、黑字变亮字，alpha 保留', () => {
  const image = makeImage(16, 16);
  for (let y = 3; y < 7; y += 1) for (let x = 2; x < 12; x += 1) setPixel(image, x, y, [10, 10, 12, 255]);
  const before = new Uint8ClampedArray(image.data);

  const result = convertImage(image, [
    { id: 't1', type: 'text', x: 0, y: 0, width: 16, height: 16, feather: 0 },
  ]);
  const out = result.output.data;

  // 输入缓冲未被修改
  assert.deepEqual(Array.from(image.data), Array.from(before));

  const whiteY = relativeLuminance(out[0], out[1], out[2]);
  assert.ok(whiteY < 0.2, `白纸应映射为深色，实际 Y=${whiteY}`);
  const inkIndex = (5 * 16 + 5) * 4; // 黑字块内
  const inkY = relativeLuminance(out[inkIndex], out[inkIndex + 1], out[inkIndex + 2]);
  assert.ok(inkY > 0.6, `黑字应映射为亮色，实际 Y=${inkY}`);
  // alpha 不变
  assert.equal(out[(0 * 16 + 0) * 4 + 3], 255);
});

test('透明像素（含任意 RGB）逐字节保留，绝不填黑', () => {
  const image = makeImage(8, 8);
  // 右下角 2x2 完全透明，RGB 是奇怪的颜色（模拟 PNG 透明通道携带的底色）
  for (let y = 6; y < 8; y += 1) for (let x = 6; x < 8; x += 1) setPixel(image, x, y, [12, 34, 56, 0]);

  const result = convertImage(image, [
    { id: 't', type: 'text', x: 0, y: 0, width: 8, height: 8, feather: 4 },
    { id: 'p', type: 'photo', x: 4, y: 4, width: 4, height: 4, feather: 2 },
  ]);
  for (let y = 6; y < 8; y += 1) {
    for (let x = 6; x < 8; x += 1) {
      const i = (y * 8 + x) * 4;
      assert.deepEqual(Array.from(result.output.data.subarray(i, i + 4)), [12, 34, 56, 0],
        `透明像素 (${x},${y}) 被改写`);
    }
  }
  // 其他像素不允许出现 alpha=0
  assert.equal(result.output.data[3], 255);
});

test('优先级交叉：keep 区域内部完全等于原像素，覆盖文字变换', () => {
  const image = makeImage(20, 20); // 全白
  const result = convertImage(image, [
    { id: 't', type: 'text', x: 0, y: 0, width: 20, height: 20, feather: 0 },
    { id: 'k', type: 'keep', x: 5, y: 5, width: 10, height: 10, feather: 0 },
  ]);
  const out = result.output.data;
  const center = (10 * 20 + 10) * 4;
  assert.deepEqual(Array.from(out.subarray(center, center + 4)), [255, 255, 255, 255]);
  // 文字区（keep 之外）的白纸被深色化
  const corner = 0;
  assert.ok(relativeLuminance(out[corner], out[corner + 1], out[corner + 2]) < 0.25);
  // 报告记录交叉与胜者
  assert.equal(result.report.overlaps.length, 1);
  assert.equal(result.report.overlaps[0].winnerId, 'k');
});

test('photo 区域同样保持原像素（含彩色内容）', () => {
  const image = makeImage(12, 12);
  setPixel(image, 6, 6, [200, 60, 40, 255]);
  const result = convertImage(image, [
    { id: 't', type: 'text', x: 0, y: 0, width: 12, height: 12, feather: 0 },
    { id: 'p', type: 'photo', x: 4, y: 4, width: 4, height: 4, feather: 0 },
  ]);
  const i = (6 * 12 + 6) * 4;
  assert.deepEqual(Array.from(result.output.data.subarray(i, i + 4)), [200, 60, 40, 255]);
});

test('低对比淡色样块产生提示瓦片，报告含坐标与对比度', () => {
  const W = 200;
  const H = 200;
  const image = makeImage(W, H);
  // 一条淡灰「文字」：若干 3x10 的 #9aa0a6 块
  for (let gx = 0; gx < 12; gx += 1) {
    for (let y = 100; y < 112; y += 1) {
      for (let x = 20 + gx * 12; x < 20 + gx * 12 + 7; x += 1) setPixel(image, x, y, [154, 160, 166, 255]);
    }
  }
  const result = convertImage(image, [
    { id: 't-note', type: 'text', x: 0, y: 80, width: 200, height: 60, feather: 0 },
  ]);
  assert.ok(result.report.hints.length >= 1, '应检出低对比瓦片');
  const hint = result.report.hints.find((h) => h.regionId === 't-note');
  assert.ok(hint);
  assert.ok(hint.sourceContrast < 4.5, `源对比度应低，实际 ${hint.sourceContrast}`);
  assert.ok(Number.isFinite(hint.x) && Number.isFinite(hint.y));
  assert.ok(hint.outputContrast >= 4.5, `转换后应达标，实际 ${hint.outputContrast}`);
});

test('probePixel 从输出坐标回溯原坐标与覆盖链', () => {
  const image = makeImage(40, 40);
  const regions = [
    { id: 't', type: 'text', x: 0, y: 0, width: 40, height: 40, feather: 0 },
    { id: 'k', type: 'keep', x: 10, y: 10, width: 20, height: 20, feather: 0 },
  ];
  const result = convertImage(image, regions);
  const probe = probePixel(image, result.output.data, regions, 15.4, 16.6);
  assert.equal(probe.x, 15);
  assert.equal(probe.y, 16);
  assert.equal(probe.winner.id, 'k');
  assert.equal(probe.covering[0].id, 'k');
  assert.equal(probe.source.r, 255);
});

test('拒绝非法图像', () => {
  assert.throws(() => convertImage({ width: 0, height: 10, data: new Uint8Array(0) }), /尺寸/);
  assert.throws(() => convertImage({ width: 10, height: 10, data: new Uint8Array(10) }), /RGBA/);
});
