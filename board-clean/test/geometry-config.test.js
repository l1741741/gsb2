import test from 'node:test';
import assert from 'node:assert/strict';
import {
  rasterizeShape,
  featherMask,
  labelComponents,
  shapeArea,
  pointInShape,
} from '../src/core/geometry.js';
import { normalizeConfig, computeOverlaps, DEFAULT_PROCESSING } from '../src/core/config.js';
import { buildMaskSet, assignCodes } from '../src/core/compose.js';

test('rect 掩码只覆盖形状内部像素中心', () => {
  const mask = rasterizeShape({ shape: 'rect', x: 10, y: 20, width: 5, height: 4 }, 100, 100);
  assert.equal(mask[(22) * 100 + 12], 1); // 中心 (12.5,22.5)
  assert.equal(mask[20 * 100 + 10], 1); // 像素 (20,10) 中心 (10.5,20.5) 在边界内
  // 明确的外部点
  assert.equal(mask[19 * 100 + 10], 0); // y 中心 19.5 < 20
  assert.equal(mask[24 * 100 + 16], 0); // y 中心 24.5 > 24（该行也不在光栅范围）
  let count = 0;
  for (const v of mask) if (v === 1) count += 1;
  assert.ok(count >= 16 && count <= 20, `rect 覆盖像素数异常: ${count}`);
});

test('polygon 三角形光栅化面积合理', () => {
  const tri = { shape: 'polygon', points: [[10, 10], [50, 10], [30, 40]] };
  assert.ok(Math.abs(shapeArea(tri) - 600) < 1e-6);
  const mask = rasterizeShape(tri, 80, 80);
  assert.equal(pointInShape(tri, 30, 20), true);
  assert.equal(pointInShape(tri, 70, 70), false);
  let count = 0;
  for (const v of mask) if (v === 1) count += 1;
  assert.ok(count > 200 && count < 700, `三角覆盖 ${count}`);
});

test('ellipse 掩码中心在内、远角在外', () => {
  const e = { shape: 'ellipse', cx: 40, cy: 40, rx: 20, ry: 10 };
  const mask = rasterizeShape(e, 80, 80);
  assert.equal(mask[40 * 80 + 40], 1);
  assert.equal(mask[5 * 80 + 5], 0);
});

test('羽化掩码在边界处连续过渡且内部接近 1', () => {
  const bin = rasterizeShape({ shape: 'rect', x: 40, y: 40, width: 40, height: 40 }, 120, 120);
  const soft = featherMask(bin, 120, 120, 8);
  assert.ok(soft[60 * 120 + 60] > 0.98, '内部应接近 1');
  const edge = soft[40 * 120 + 60]; // 硬边 y=40 附近
  assert.ok(edge > 0.1 && edge < 0.9, `边界 alpha 应在过渡带: ${edge}`);
  // 相邻像素最大跳变有界（无硬切色带）
  let maxStep = 0;
  for (let y = 30; y < 55; y += 1) {
    for (let x = 50; x < 70; x += 1) {
      maxStep = Math.max(maxStep, Math.abs(soft[y * 120 + x] - soft[y * 120 + x + 1]));
      maxStep = Math.max(maxStep, Math.abs(soft[y * 120 + x] - soft[(y + 1) * 120 + x]));
    }
  }
  assert.ok(maxStep < 0.25, `羽化相邻跳变过大: ${maxStep}`);
  const hard = featherMask(bin, 120, 120, 0);
  assert.equal(hard[60 * 120 + 60], 1);
});

test('连通域标记能聚出两个独立块', () => {
  const bin = new Uint8Array(8 * 8);
  // 块 A：(2,2),(3,2),(2,3)
  bin[2 * 8 + 2] = 1;
  bin[2 * 8 + 3] = 1;
  bin[3 * 8 + 2] = 1;
  // 块 B：(5,5),(6,5)
  bin[5 * 8 + 5] = 1;
  bin[5 * 8 + 6] = 1;
  const comps = labelComponents(bin, 8, 8, { minArea: 2 });
  assert.equal(comps.length, 2);
  const total = comps.reduce((s, c) => s + c.area, 0);
  assert.equal(total, 5);
});

test('normalizeConfig 填充默认值并按优先级/ id 排序叠绘', () => {
  const cfg = normalizeConfig({
    image: 'a.png',
    regions: [
      { id: 'r2', kind: 'photo', shape: 'rect', x: 0, y: 0, width: 10, height: 10 },
      { id: 'r1', kind: 'stamp', shape: 'rect', x: 0, y: 0, width: 10, height: 10 },
      { id: 'r3', kind: 'pencil', shape: 'rect', x: 0, y: 0, width: 10, height: 10 },
    ],
    blankSamples: [{ id: 'b1', shape: 'rect', x: 0, y: 0, width: 4, height: 4 }],
  });
  assert.equal(cfg.paintOrder.map((r) => r.id).join(','), 'r3,r2,r1'); // pencil10 < photo20 < stamp30
  assert.equal(cfg.regions.find((r) => r.id === 'r1').treatment, 'stamp-ink');
  assert.equal(cfg.regions.find((r) => r.id === 'r2').treatment, 'photo-full');
  assert.equal(cfg.processing.paperTarget, DEFAULT_PROCESSING.paperTarget);
});

test('同优先级按 id 字典序确定叠绘顺序', () => {
  const cfg = normalizeConfig({
    regions: [
      { id: 'z', kind: 'region', shape: 'rect', x: 0, y: 0, width: 1, height: 1, priority: 5 },
      { id: 'a', kind: 'region', shape: 'rect', x: 0, y: 0, width: 1, height: 1, priority: 5 },
    ],
    blankSamples: [],
  });
  assert.deepEqual(cfg.paintOrder.map((r) => r.id), ['a', 'z']);
});

test('配置校验对坏输入抛出 CONFIG_INVALID', () => {
  assert.throws(() => normalizeConfig({ regions: [{ kind: 'nope', shape: 'rect', x: 0, y: 0, width: 1, height: 1 }] }), /不支持/);
  assert.throws(() => normalizeConfig({ blankSamples: [{ shape: 'rect', x: 0, y: 0, width: 0, height: 1 }] }), /正数/);
  assert.throws(() => normalizeConfig({ regions: [{ id: 'x', shape: 'polygon', points: [[0, 0], [1, 1]] }] }), /至少 3/);
  assert.throws(() => normalizeConfig({ regions: [{ id: 'dup', shape: 'rect', x: 0, y: 0, width: 1, height: 1 }], blankSamples: [{ id: 'dup', shape: 'rect', x: 0, y: 0, width: 1, height: 1 }] }), /重复/);
  assert.throws(() => normalizeConfig({ processing: { minGain: 2, maxGain: 1 } }), /minGain/);
});

test('编号优先沿用 id 数字后缀，删样本后地图编号稳定', () => {
  const cfg = normalizeConfig({
    regions: [{ id: 'stamp-2', kind: 'stamp', shape: 'rect', x: 0, y: 0, width: 1, height: 1 }],
    blankSamples: [
      { id: 'b1', shape: 'rect', x: 0, y: 0, width: 1, height: 1 },
      { id: 'b5', shape: 'rect', x: 0, y: 0, width: 1, height: 1 },
    ],
  });
  const codes = assignCodes(cfg);
  assert.equal(codes.regionCodes.get('stamp-2'), 'S2');
  assert.equal(codes.sampleCodes.get('b1'), 'B1');
  assert.equal(codes.sampleCodes.get('b5'), 'B5');
  const maskSet = buildMaskSet(cfg, 20, 20);
  assert.equal(maskSet.samples[1].code, 'B5');
});

test('computeOverlaps 给出确定性的上层归属', () => {
  const cfg = normalizeConfig({
    regions: [
      { id: 'p', kind: 'photo', shape: 'rect', x: 0, y: 0, width: 100, height: 100 },
      { id: 's', kind: 'stamp', shape: 'rect', x: 50, y: 50, width: 50, height: 50 },
    ],
    blankSamples: [],
  });
  const maskSet = buildMaskSet(cfg, 120, 120);
  const entries = maskSet.regions.map((r) => ({ region: r.entry, mask: r.binary }));
  const overlaps = computeOverlaps(entries);
  assert.equal(overlaps.length, 1);
  assert.equal(overlaps[0].topId, 's');
  assert.equal(overlaps[0].bottomId, 'p');
  assert.ok(overlaps[0].areaPx > 0);
});
