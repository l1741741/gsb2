import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeIllumination } from '../src/core/illumination.js';
import { rasterizeShape } from '../src/core/geometry.js';
import { DEFAULT_PROCESSING } from '../src/core/config.js';
import { createFloatRGB } from '../src/core/raster.js';

const W = 240;
const H = 200;

function buildSynthetic() {
  const src = createFloatRGB(W, H);
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      let L = 180 + 40 * (x / W); // 从左 180 到右 220 的平缓梯度
      // 底部中央大面积暗斑（核心约 90），模拟缺少采样覆盖的阴影
      const q = ((x - 120) / 60) ** 2 + ((y - 165) / 40) ** 2;
      if (q < 6) L *= 1 - 0.55 * Math.exp(-q * 1.0);
      const i = (y * W + x) * 3;
      src.data[i] = L;
      src.data[i + 1] = L;
      src.data[i + 2] = L;
    }
  }
  return src;
}

const proc = {
  ...DEFAULT_PROCESSING,
  paperTarget: 246,
  basisRadius: 60,
  darkPaperLevel: 170,
  gridCell: 16,
  sampleScale: 60,
};

function sampleMasks(shapes) {
  return shapes.map((shape, i) => ({ entry: { id: `s${i + 1}`, shape }, mask: rasterizeShape(shape, W, H) }));
}

test('样本测量给出稳健纸色，增益随空间变化（不是统一减亮度）', () => {
  const src = buildSynthetic();
  const masks = sampleMasks([
    { shape: 'rect', x: 12, y: 12, width: 48, height: 36 },
    { shape: 'rect', x: 180, y: 12, width: 48, height: 36 },
  ]);
  const a = analyzeIllumination(src, W, H, masks, proc);
  assert.ok(a.gain.every((v) => Number.isFinite(v)), 'gain 不得含 NaN');

  const gainAt = (x, y) => a.gain[(y * W + x) * 3];
  const gLeft = gainAt(5, 100);
  const gRight = gainAt(235, 100);
  assert.ok(gLeft > gRight + 0.05, `暗侧增益应更大: left=${gLeft} right=${gRight}`);
  assert.ok(gLeft > 1.1 && gRight < 1.25);

  // 校正后水平条带亮度被拉平（原梯度跨度 40），证明是平场校正而非整体压暗。
  let min = 255;
  let max = 0;
  for (let x = 0; x < W; x += 1) {
    const p = (100 * W + x) * 3;
    const corrected = Math.min(255, src.data[p] * a.gain[p]);
    min = Math.min(min, corrected);
    max = Math.max(max, corrected);
  }
  assert.ok(max - min < 15, `校正后条带仍不均匀: ${min.toFixed(1)}..${max.toFixed(1)}`);
});

test('过暗且远离空白采样的连通区域产生 W 警告与低置信度', () => {
  const src = buildSynthetic();
  const masks = sampleMasks([
    { shape: 'rect', x: 12, y: 12, width: 48, height: 36 },
    { shape: 'rect', x: 180, y: 12, width: 48, height: 36 },
  ]);
  const a = analyzeIllumination(src, W, H, masks, proc);
  const warn = a.warnings.find((w) => w.code === 'dark-without-blank-reference');
  assert.ok(warn, '应给出暗区无依据警告');
  assert.ok(warn.bbox.x0 < 140 && warn.bbox.x1 > 100, `警告框横向覆盖暗斑: ${JSON.stringify(warn.bbox)}`);
  assert.ok(warn.bbox.y1 > 180, `警告框应到达底部暗斑: ${JSON.stringify(warn.bbox)}`);
  assert.ok(warn.areaPx > 200);
  const coreConf = a.confidence[172 * W + 120];
  assert.ok(coreConf < 0.3, `暗斑核心置信度应低: ${coreConf}`);
});

test('暗斑内有足够大的空白采样时不产生无依据警告', () => {
  const src = buildSynthetic();
  const masks = sampleMasks([
    { shape: 'rect', x: 12, y: 12, width: 48, height: 36 },
    { shape: 'rect', x: 180, y: 12, width: 48, height: 36 },
    // 大面积采样覆盖整个暗斑核心（与真实配置中 b4 的用法一致）
    { shape: 'rect', x: 72, y: 142, width: 96, height: 52 },
  ]);
  masks[2].entry.id = 'b-blob';
  const a = analyzeIllumination(src, W, H, masks, proc);
  assert.equal(a.warnings.some((w) => w.code === 'dark-without-blank-reference'), false);
});

test('没有任何空白采样时给出 no-blank-samples 警告且结果仍有限', () => {
  const src = buildSynthetic();
  const a = analyzeIllumination(src, W, H, [], proc);
  assert.ok(a.warnings.some((w) => w.code === 'no-blank-samples'));
  assert.ok(a.gain.every((v) => Number.isFinite(v)));
  assert.ok(a.confidence.every((v) => Number.isFinite(v)));
});
