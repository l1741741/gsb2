#!/usr/bin/env node
/**
 * Node 侧像素校验（无需浏览器）：用 @napi-rs/canvas（Skia）真实栅格化
 * 编译后的同一套 renderFrame 管线，执行与 src/selftest.ts 同构的断言，
 * 并导出全图 / 关键区域裁剪 / 叠加层预览到临时目录供肉眼核对。
 *
 * 这是开发期校验工具（@napi-rs/canvas 仅在 devDependencies）；
 * 应用本身在浏览器中运行，零运行时依赖。
 * 用法：npm run check:node
 */
import { createCanvas } from '@napi-rs/canvas';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';

import { buildSampleFile } from '../dist/sample.js';
import { analyzeFile } from '../dist/issues.js';
import { renderFrame } from '../dist/render.js';
import { computeWidthProfile } from '../dist/brush.js';
import { timeRange } from '../dist/format.js';
import { DEFAULT_BRUSH } from '../dist/types.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const verifyDir = join(process.env.TMPDIR || os.tmpdir(), 'ink-proof-verify-node');
mkdirSync(verifyDir, { recursive: true });

class NodeLayerAllocator {
  constructor() {
    this.pool = [];
  }
  acquire(width, height) {
    let canvas = this.pool.pop();
    if (!canvas) canvas = createCanvas(width, height);
    else {
      canvas.width = width;
      canvas.height = height;
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, width, height);
    return { canvas, ctx };
  }
  release(layer) {
    this.pool.push(layer.canvas);
  }
}

function renderCanvas(file, brush, scale, time, decorations = false, overlays = undefined, analysis = null) {
  const width = Math.round(file.canvas.width * scale);
  const height = Math.round(file.canvas.height * scale);
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  const profiles = file.strokes.map((s) => computeWidthProfile(s, file.canvas, brush));
  renderFrame(ctx, file, {
    time,
    brush,
    deviceScale: scale,
    docToCss: scale,
    dpr: 1,
    decorations,
    overlays,
    analysis,
    profiles,
    layers: new NodeLayerAllocator(),
  });
  return canvas;
}

function proofBrush(over = {}) {
  return {
    ...DEFAULT_BRUSH,
    maxWidth: 7,
    minWidth: 0.8,
    pressureGamma: 0.9,
    speedResponse: 0.6,
    speedRef: 1000,
    widthSmoothing: 0.35,
    inkAlpha: 0.5,
    inkColor: '#16233b',
    pipeline: 'ribbon',
    ...over,
  };
}

function sampleRegion(canvas, xDev, yDev, r = 2) {
  const ctx = canvas.getContext('2d');
  const x0 = Math.max(0, Math.round(xDev) - r);
  const y0 = Math.max(0, Math.round(yDev) - r);
  const w = Math.min(canvas.width - x0, r * 2 + 1);
  const h = Math.min(canvas.height - y0, r * 2 + 1);
  const data = ctx.getImageData(x0, y0, w, h).data;
  let sa = 0;
  let sr = 0;
  let sg = 0;
  let sb = 0;
  let n = 0;
  for (let i = 0; i < data.length; i += 4) {
    sa += data[i + 3];
    sr += data[i];
    sg += data[i + 1];
    sb += data[i + 2];
    n++;
  }
  return { a: sa / n, r: sr / n, g: sg / n, b: sb / n };
}

function sampleMaxAlpha(canvas, xDev, yDev, r = 3) {
  const ctx = canvas.getContext('2d');
  const x0 = Math.max(0, Math.round(xDev) - r);
  const y0 = Math.max(0, Math.round(yDev) - r);
  const w = Math.min(canvas.width - x0, r * 2 + 1);
  const h = Math.min(canvas.height - y0, r * 2 + 1);
  const data = ctx.getImageData(x0, y0, w, h).data;
  let max = 0;
  for (let i = 3; i < data.length; i += 4) max = Math.max(max, data[i]);
  return max;
}

function hashCanvas(canvas) {
  const data = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
  let h = 0x811c9dc5;
  for (let i = 0; i < data.length; i++) {
    h ^= data[i];
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function sliceStrokes(file, ids) {
  return { ...file, strokes: file.strokes.filter((s) => ids.includes(s.id)) };
}

function twoCrossingStrokes(colors) {
  return {
    format: 'ink-proof/1',
    canvas: { width: 800, height: 600 },
    strokes: [
      { id: 'h', color: colors?.[0], points: [{ x: 100 / 800, y: 300 / 600, t: 0, p: 1 }, { x: 700 / 800, y: 300 / 600, t: 200, p: 1 }] },
      { id: 'v', color: colors?.[1], points: [{ x: 400 / 800, y: 100 / 600, t: 300, p: 1 }, { x: 400 / 800, y: 500 / 600, t: 500, p: 1 }] },
    ],
  };
}

const results = [];
const add = (id, name, pass, detail, metrics) => results.push({ id, name, pass, detail, metrics });

const sample = buildSampleFile();
const end = timeRange(sample).end;

// 1. 确定性
try {
  const brush = proofBrush();
  const times = [120, 700, 1300, 2400, 3100, 4100, 4900, 6500];
  const fwd = new Map();
  for (const t of times) fwd.set(t, hashCanvas(renderCanvas(sample, brush, 1, t)));
  const back = new Map();
  for (const t of [...times].reverse()) back.set(t, hashCanvas(renderCanvas(sample, brush, 1, t)));
  let ok = true;
  const bad = [];
  for (const t of times) if (fwd.get(t) !== back.get(t)) { ok = false; bad.push(t); }
  const h1 = hashCanvas(renderCanvas(sample, brush, 1, 2600));
  const h2 = hashCanvas(renderCanvas(sample, brush, 1, 2600));
  add('determinism', '时刻确定性（拖回=逐帧）', ok && h1 === h2,
    ok && h1 === h2 ? '8 时刻正/逆序哈希一致，同刻两次一致' : `不一致时刻 ${bad.join(',')}`, { frames: times.length });
} catch (e) { add('determinism', '时刻确定性', false, String(e)); }

// 2. 同笔自交
try {
  const loopFile = sliceStrokes(sample, ['self-cross-loop']);
  const analysis = analyzeFile(loopFile);
  const allCrosses = analysis.markers.filter((m) => m.kind === 'cross');
  const crosses = allCrosses.filter((m) => Math.hypot(m.x - 600, m.y - 320) < 14 || Math.hypot(m.x - 720, m.y - 200) < 14);
  if (crosses.length === 0) throw new Error('未定位设计交点');
  const ribbon = renderCanvas(loopFile, proofBrush({ pipeline: 'ribbon' }), 2, end);
  const naive = renderCanvas(loopFile, proofBrush({ pipeline: 'segments' }), 2, end);
  const expectedInterior = Math.round(255 * 0.5);
  let ribbonMaxDelta = 0;
  let naiveCrossMin = Infinity;
  const details = [];
  for (const m of crosses) {
    const cr = sampleMaxAlpha(ribbon, m.x * 2, m.y * 2, 3);
    const cn = sampleMaxAlpha(naive, m.x * 2, m.y * 2, 3);
    ribbonMaxDelta = Math.max(ribbonMaxDelta, Math.abs(cr - expectedInterior));
    naiveCrossMin = Math.min(naiveCrossMin, cn);
    details.push(`(${m.x.toFixed(0)},${m.y.toFixed(0)}) ribbon=${cr}(期望${expectedInterior}) naive=${cn}(单层${expectedInterior})`);
  }
  const ok = ribbonMaxDelta <= 14 && naiveCrossMin >= 170;
  add('self-cross', '同笔自交不重复加深', ok,
    `ribbon 交叉 αmax 与单层值差 ${ribbonMaxDelta.toFixed(1)}；对照交叉 αmax 最小 ${naiveCrossMin.toFixed(0)}（累积加深）。${details.join('；')}`,
    { ribbonMaxDelta, naiveCrossMin, crossings: crosses.length });
} catch (e) { add('self-cross', '同笔自交不重复加深', false, String(e)); }

// 3. 两笔叠加顺序
try {
  const two = twoCrossingStrokes(['#16233b', '#b91c1c']);
  const canvas = renderCanvas(two, proofBrush({ inkAlpha: 0.5 }), 2, end);
  const overlap = sampleRegion(canvas, 400 * 2, 300 * 2, 3);
  const onlyH = sampleRegion(canvas, 150 * 2, 300 * 2, 3);
  const onlyV = sampleRegion(canvas, 400 * 2, 150 * 2, 3);
  const ok = overlap.a > onlyH.a + 35 && overlap.a > onlyV.a + 35 && overlap.r > onlyH.r + 40 && overlap.r > overlap.g + 30;
  add('cross-strokes', '两笔相盖保留叠加顺序', ok,
    `交叉 α=${overlap.a.toFixed(0)}（横 ${onlyH.a.toFixed(0)} / 竖 ${onlyV.a.toFixed(0)}）；RGB=(${overlap.r.toFixed(0)},${overlap.g.toFixed(0)},${overlap.b.toFixed(0)})`,
    { overlapAlpha: overlap.a });
} catch (e) { add('cross-strokes', '两笔相盖保留叠加顺序', false, String(e)); }

// 4. 倍率比例
try {
  const one = sliceStrokes(twoCrossingStrokes(), ['h']);
  const constant = proofBrush({ maxWidth: 10, minWidth: 10, pressureGamma: 1, speedResponse: 0, widthSmoothing: 0, inkAlpha: 1 });
  const c1 = renderCanvas(one, constant, 1, end);
  const c4 = renderCanvas(one, constant, 4, end);
  const thickness = (canvas, xDoc, yDoc, scale) => {
    const ctx = canvas.getContext('2d');
    const xDev = Math.round(xDoc * scale);
    const yDev = Math.round(yDoc * scale);
    const y0 = Math.max(0, yDev - 30 * scale);
    const h = 60 * scale + 1;
    const col = ctx.getImageData(xDev, y0, 1, Math.min(h, canvas.height - y0)).data;
    let top = -1;
    let bottom = -1;
    for (let y = 0; y < col.length / 4; y++) {
      if (col[y * 4 + 3] > 200) { if (top < 0) top = y; bottom = y; }
    }
    return top < 0 ? 0 : bottom - top + 1;
  };
  const t1 = thickness(c1, 400, 300, 1);
  const t4 = thickness(c4, 400, 300, 4);
  const dimsOk = c1.width === 800 && c1.height === 600 && c4.width === 3200 && c4.height === 2400;
  const ratioOk = Math.abs(t4 - t1 * 4) <= 6 && t1 >= 8 && t1 <= 13;
  add('scale-proportional', '导出倍率下位置/笔宽成比例', dimsOk && ratioOk,
    `1× ${c1.width}x${c1.height} 笔宽 ${t1}px；4× ${c4.width}x${c4.height} 笔宽 ${t4}px（期望≈40）`, { t1, t4 });
} catch (e) { add('scale-proportional', '导出倍率下位置/笔宽成比例', false, String(e)); }

// 5. 样例特征
try {
  const analysis = analyzeFile(sample);
  const kinds = new Set(analysis.markers.map((m) => m.kind));
  const ok = ['corner', 'cross', 'junction'].every((k) => kinds.has(k)) && analysis.stats.points > 50;
  const s = analysis.stats;
  add('sample-features', '样例含转弯/自交/相接且可检测', ok,
    `标记 ${analysis.markers.length}；转弯 ${s.sharpTurns}、自交 ${s.selfCrossings}、相接 ${s.junctions}、稀疏 ${s.sparseSegments}、重复 ${s.duplicatePoints}、零压 ${s.zeroPressurePoints}、停顿 ${s.longPauses}`);
} catch (e) { add('sample-features', '样例特征检测', false, String(e)); }

/* ---------------- 导出可视化产物 ---------------- */
const sampleBrush = proofBrush({ inkAlpha: 0.9 });
const full2 = renderCanvas(sample, sampleBrush, 2, end);
writeFileSync(join(verifyDir, 'full-ribbon-2x.png'), full2.toBuffer('image/png'));

const overlay2 = renderCanvas(sample, sampleBrush, 2, end, true,
  { points: true, polyline: true, issues: true, grid: true }, analyzeFile(sample));
writeFileSync(join(verifyDir, 'overlay-all-2x.png'), overlay2.toBuffer('image/png'));

function crop(srcCanvas, scale, r, name) {
  const c = createCanvas(Math.round(r.w * scale), Math.round(r.h * scale));
  const ctx = c.getContext('2d');
  ctx.drawImage(srcCanvas, r.x * scale, r.y * scale, r.w * scale, r.h * scale, 0, 0, c.width, c.height);
  writeFileSync(join(verifyDir, name), c.toBuffer('image/png'));
}
const ribbon3 = renderCanvas(sample, sampleBrush, 3, end);
const naive4 = renderCanvas(sample, proofBrush({ pipeline: 'segments', inkAlpha: 0.9 }), 4, end);
crop(ribbon3, 3, { x: 60, y: 105, w: 390, h: 190 }, 'crop-turn-ribbon-3x.png');
crop(ribbon3, 3, { x: 560, y: 270, w: 190, h: 130 }, 'crop-loop-cross-ribbon-3x.png');
crop(ribbon3, 3, { x: 60, y: 450, w: 540, h: 150 }, 'crop-junction-ribbon-3x.png');
crop(ribbon3, 3, { x: 580, y: 440, w: 200, h: 170 }, 'crop-sparse-ribbon-3x.png');
crop(naive4, 4, { x: 60, y: 105, w: 390, h: 190 }, 'crop-turn-naive-4x.png');
crop(naive4, 4, { x: 560, y: 270, w: 190, h: 130 }, 'crop-cross-naive-4x.png');
crop(overlay2, 2, { x: 60, y: 100, w: 400, h: 200 }, 'crop-overlay-turn-2x.png');

const report = { ok: results.every((r) => r.pass), results, verifyDir, root };
writeFileSync(join(verifyDir, 'node-pixel-report.json'), JSON.stringify(report, null, 2));

for (const r of results) {
  console.log(`${r.pass ? 'PASS' : 'FAIL'}  ${r.id} — ${r.name}`);
  console.log(`       ${r.detail}`);
}
console.log(`\n产物目录: ${verifyDir}`);
console.log(`结论: ${report.ok ? '全部通过' : '存在失败项'}`);
process.exit(report.ok ? 0 : 1);
