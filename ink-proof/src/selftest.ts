/**
 * 浏览器内像素级自检：用真实 Canvas 2D 栅格化验证任务的关键承诺。
 * 由侧栏「运行像素自检」触发，也被 scripts/headless-check.mjs 在无头 Chrome
 * 中自动执行并读取结果。Node 单元测试覆盖纯逻辑；这里覆盖真实栅格合成。
 */

import { buildSampleFile } from './sample.js';
import { analyzeFile } from './issues.js';
import { renderInkCanvas } from './export.js';
import { DEFAULT_BRUSH, type BrushSettings, type InkFile } from './types.js';

export interface CheckResult {
  id: string;
  name: string;
  pass: boolean;
  detail: string;
  metrics?: Record<string, number>;
}

export interface SelfCheckReport {
  ok: boolean;
  results: CheckResult[];
}

const HALF_ALPHA = 0.5;

function proofBrush(over: Partial<BrushSettings> = {}): BrushSettings {
  return {
    ...DEFAULT_BRUSH,
    maxWidth: 7,
    minWidth: 0.8,
    pressureGamma: 0.9,
    speedResponse: 0.6,
    speedRef: 1000,
    widthSmoothing: 0.35,
    inkAlpha: HALF_ALPHA,
    inkColor: '#16233b',
    pipeline: 'ribbon',
    ...over,
  };
}

function ctxOf(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('no 2d ctx');
  return ctx;
}

/** 取设备像素坐标周围 r 半径内的平均 alpha（0..255）与平均 RGB */
function sampleRegion(
  canvas: HTMLCanvasElement,
  xDev: number,
  yDev: number,
  r = 2,
): { a: number; r: number; g: number; b: number } {
  const ctx = ctxOf(canvas);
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
    sa += data[i + 3]!;
    sr += data[i]!;
    sg += data[i + 1]!;
    sb += data[i + 2]!;
    n++;
  }
  return { a: sa / n, r: sr / n, g: sg / n, b: sb / n };
}

/** 区域内最大 alpha（用于判断完全覆盖的墨迹 interior，避开细笔边缘稀释） */
function sampleMaxAlpha(canvas: HTMLCanvasElement, xDev: number, yDev: number, r = 3): number {
  const ctx = ctxOf(canvas);
  const x0 = Math.max(0, Math.round(xDev) - r);
  const y0 = Math.max(0, Math.round(yDev) - r);
  const w = Math.min(canvas.width - x0, r * 2 + 1);
  const h = Math.min(canvas.height - y0, r * 2 + 1);
  const data = ctx.getImageData(x0, y0, w, h).data;
  let max = 0;
  for (let i = 3; i < data.length; i += 4) max = Math.max(max, data[i]!);
  return max;
}

/** 全图 FNV-1a 哈希（只哈希 RGBA 字节），用于确定性比对 */
function hashCanvas(canvas: HTMLCanvasElement): number {
  const data = ctxOf(canvas).getImageData(0, 0, canvas.width, canvas.height).data;
  let h = 0x811c9dc5;
  for (let i = 0; i < data.length; i++) {
    h ^= data[i]!;
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function sliceStrokes(file: InkFile, ids: string[]): InkFile {
  return { ...file, strokes: file.strokes.filter((s) => ids.includes(s.id ?? '')) };
}

/** 合成两笔独立交叉（用于跨笔叠加与顺序检查） */
function twoCrossingStrokes(colors?: [string, string]): InkFile {
  return {
    format: 'ink-proof/1',
    canvas: { width: 800, height: 600 },
    strokes: [
      {
        id: 'h',
        color: colors?.[0],
        points: [
          { x: 100 / 800, y: 300 / 600, t: 0, p: 1 },
          { x: 700 / 800, y: 300 / 600, t: 200, p: 1 },
        ],
      },
      {
        id: 'v',
        color: colors?.[1],
        points: [
          { x: 400 / 800, y: 100 / 600, t: 300, p: 1 },
          { x: 400 / 800, y: 500 / 600, t: 500, p: 1 },
        ],
      },
    ],
  };
}

export async function runSelfCheck(sample: InkFile = buildSampleFile()): Promise<SelfCheckReport> {
  const results: CheckResult[] = [];
  const add = (r: CheckResult) => results.push(r);

  // ---- 1. 确定性：同一时刻两次渲染字节一致；乱序渲染不污染结果 ----
  try {
    const brush = proofBrush();
    const times = [120, 700, 1300, 2400, 3100, 4100, 4900, 6500];
    const hashesForward = new Map<number, number>();
    for (const t of times) {
      const c = renderInkCanvas(sample, brush, { scale: 1, time: t });
      hashesForward.set(t, hashCanvas(c));
    }
    const hashesBackward = new Map<number, number>();
    for (const t of [...times].reverse()) {
      const c = renderInkCanvas(sample, brush, { scale: 1, time: t });
      hashesBackward.set(t, hashCanvas(c));
    }
    let deterministic = true;
    const mismatches: number[] = [];
    for (const t of times) {
      if (hashesForward.get(t) !== hashesBackward.get(t)) {
        deterministic = false;
        mismatches.push(t);
      }
    }
    // 同一 T 连续渲染两次
    const a = renderInkCanvas(sample, brush, { scale: 1, time: 2600 });
    const b = renderInkCanvas(sample, brush, { scale: 1, time: 2600 });
    const sameTwice = hashCanvas(a) === hashCanvas(b);
    add({
      id: 'determinism',
      name: '时刻确定性（拖回=逐帧）',
      pass: deterministic && sameTwice,
      detail: deterministic && sameTwice
        ? `8 个时刻正序/逆序哈希全部一致，同刻两次渲染一致`
        : `哈希不一致时刻：${mismatches.join(',')}；同刻一致=${sameTwice}`,
      metrics: { frames: times.length },
    });
  } catch (err) {
    add({ id: 'determinism', name: '时刻确定性', pass: false, detail: String(err) });
  }

  // ---- 2. 同笔自交：ribbon 交叉处不重复加深；segments 对照会加深 ----
  try {
    const loopFile = sliceStrokes(sample, ['self-cross-loop']);
    const analysis = analyzeFile(loopFile);
    const allCrosses = analysis.markers.filter((m) => m.kind === 'cross');
    if (allCrosses.length === 0) throw new Error('样例自交检测未找到交叉点');
    // 只探针两处「落在原始采样点上」的设计交点 C'=(600,320) 与 C=(720,200)，
    // 它们也是平滑样条必然经过的点，像素采样位置确定。
    const crosses = allCrosses.filter(
      (m) =>
        Math.hypot(m.x - 600, m.y - 320) < 14 || Math.hypot(m.x - 720, m.y - 200) < 14,
    );
    if (crosses.length === 0) throw new Error(`未定位到设计交点，实际交点：${allCrosses.map((m) => `(${m.x.toFixed(0)},${m.y.toFixed(0)})`).join(' ')}`);

    const ribbon = renderInkCanvas(loopFile, proofBrush({ pipeline: 'ribbon' }), { scale: 2, time: 99999 });
    const naive = renderInkCanvas(loopFile, proofBrush({ pipeline: 'segments' }), { scale: 2, time: 99999 });

    // 单层整笔图层以 alpha=0.5 合成，完全覆盖的内部像素 alpha ≈ 255*0.5 = 128。
    const expectedInterior = Math.round(255 * HALF_ALPHA);
    let ribbonMaxDelta = 0;
    let naiveCrossMin = Infinity;
    const crossDetails: string[] = [];
    for (const m of crosses) {
      const cr = sampleMaxAlpha(ribbon, m.x * 2, m.y * 2, 3);
      const cn = sampleMaxAlpha(naive, m.x * 2, m.y * 2, 3);
      ribbonMaxDelta = Math.max(ribbonMaxDelta, Math.abs(cr - expectedInterior));
      naiveCrossMin = Math.min(naiveCrossMin, cn);
      crossDetails.push(`(${m.x.toFixed(0)},${m.y.toFixed(0)}): ribbon αmax=${cr}（期望≈${expectedInterior}）；对照 αmax=${cn}（单层≈${expectedInterior}，累积应更高）`);
    }
    // ribbon：交叉点 alpha 必须等于单层不透明度，不允许累积到更高
    const ribbonOk = ribbonMaxDelta <= 14;
    const naiveShowsBug = naiveCrossMin >= 170;
    add({
      id: 'self-cross',
      name: '同笔自交不重复加深',
      pass: ribbonOk,
      detail: ribbonOk
        ? `ribbon 交叉 alpha 与单层值 ${expectedInterior} 最大差 ${ribbonMaxDelta.toFixed(1)}（≤14）；对照管线交叉 αmax 最小 ${naiveCrossMin.toFixed(0)}，${naiveShowsBug ? '成功复现交叉加深' : '对照信号弱'}。${crossDetails[0] ?? ''}`
        : `ribbon 交叉 alpha 偏差 ${ribbonMaxDelta.toFixed(1)} 过大。${crossDetails.join(' | ')}`,
      metrics: { ribbonMaxDelta, naiveCrossMin, crossings: crosses.length },
    });
  } catch (err) {
    add({ id: 'self-cross', name: '同笔自交不重复加深', pass: false, detail: String(err) });
  }

  // ---- 3. 两笔独立相盖：按顺序叠加，alpha 与颜色都朝后笔变化 ----
  try {
    const two = twoCrossingStrokes(['#16233b', '#b91c1c']);
    const brush = proofBrush({ inkAlpha: 0.5, pipeline: 'ribbon' });
    const canvas = renderInkCanvas(two, brush, { scale: 2, time: 99999 });
    const overlap = sampleRegion(canvas, 400 * 2, 300 * 2, 3);
    const onlyH = sampleRegion(canvas, 150 * 2, 300 * 2, 3);
    const onlyV = sampleRegion(canvas, 400 * 2, 150 * 2, 3);
    // 理论：单层 α≈128；两层 source-over α≈191
    const alphaStackOk = overlap.a > onlyH.a + 35 && overlap.a > onlyV.a + 35;
    const orderColorOk = overlap.r > onlyH.r + 40 && overlap.r > overlap.g + 30; // 后画的红笔主导
    add({
      id: 'cross-strokes',
      name: '两笔相盖保留叠加顺序',
      pass: alphaStackOk && orderColorOk,
      detail: `交叉 α=${overlap.a.toFixed(0)}（横笔区 ${onlyH.a.toFixed(0)}、竖笔区 ${onlyV.a.toFixed(0)}，期望≈191 vs ≈128）；交叉 RGB=(${overlap.r.toFixed(0)},${overlap.g.toFixed(0)},${overlap.b.toFixed(0)}) 偏后笔红色`,
      metrics: { overlapAlpha: overlap.a, horizontalAlpha: onlyH.a, verticalAlpha: onlyV.a },
    });
  } catch (err) {
    add({ id: 'cross-strokes', name: '两笔相盖保留叠加顺序', pass: false, detail: String(err) });
  }

  // ---- 4. 倍率比例：尺寸与笔宽随倍率严格成比例 ----
  try {
    const one = sliceStrokes(twoCrossingStrokes(), ['h']); // 只保留水平笔
    const constant: BrushSettings = {
      ...proofBrush(),
      maxWidth: 10,
      minWidth: 10,
      pressureGamma: 1,
      speedResponse: 0,
      widthSmoothing: 0,
      inkAlpha: 1,
    };
    const c1 = renderInkCanvas(one, constant, { scale: 1, time: 99999 });
    const c4 = renderInkCanvas(one, constant, { scale: 4, time: 99999 });
    const thickness = (canvas: HTMLCanvasElement, xDoc: number, yDoc: number, scale: number): number => {
      const ctx = ctxOf(canvas);
      const xDev = Math.round(xDoc * scale);
      const yDev = Math.round(yDoc * scale);
      const col = ctx.getImageData(xDev, Math.max(0, yDev - 30 * scale), 1, 60 * scale + 1).data;
      let top = -1;
      let bottom = -1;
      for (let y = 0; y < col.length / 4; y++) {
        if (col[y * 4 + 3]! > 200) {
          if (top < 0) top = y;
          bottom = y;
        }
      }
      return top < 0 ? 0 : bottom - top + 1;
    };
    const t1 = thickness(c1, 400, 300, 1);
    const t4 = thickness(c4, 400, 300, 4);
    const dimsOk = c1.width === 800 && c1.height === 600 && c4.width === 3200 && c4.height === 2400;
    const ratioOk = Math.abs(t4 - t1 * 4) <= 6 && t1 >= 8 && t1 <= 13;
    add({
      id: 'scale-proportional',
      name: '导出倍率下位置/笔宽成比例',
      pass: dimsOk && ratioOk,
      detail: `1× 画布 ${c1.width}x${c1.height} 笔宽 ${t1}px（期望≈10）；4× 画布 ${c4.width}x${c4.height} 笔宽 ${t4}px（期望≈40）`,
      metrics: { thickness1x: t1, thickness4x: t4 },
    });
  } catch (err) {
    add({ id: 'scale-proportional', name: '导出倍率下位置/笔宽成比例', pass: false, detail: String(err) });
  }

  // ---- 5. 样例体检完整性：三类必备场景都被检测到 ----
  try {
    const analysis = analyzeFile(sample);
    const kinds = new Set(analysis.markers.map((m) => m.kind));
    const ok =
      kinds.has('corner') && kinds.has('cross') && kinds.has('junction') && analysis.stats.points > 50;
    add({
      id: 'sample-features',
      name: '样例含转弯/自交/相接且可检测',
      pass: ok,
      detail: `标记 ${analysis.markers.length} 个（${[...kinds].join('/')}）；统计：转弯 ${analysis.stats.sharpTurns}、自交 ${analysis.stats.selfCrossings}、相接 ${analysis.stats.junctions}、稀疏段 ${analysis.stats.sparseSegments}、重复点 ${analysis.stats.duplicatePoints}、零压 ${analysis.stats.zeroPressurePoints}、停顿 ${analysis.stats.longPauses}`,
      metrics: {
        markers: analysis.markers.length,
        turns: analysis.stats.sharpTurns,
        crossings: analysis.stats.selfCrossings,
        junctions: analysis.stats.junctions,
      },
    });
  } catch (err) {
    add({ id: 'sample-features', name: '样例特征检测', pass: false, detail: String(err) });
  }

  return { ok: results.every((r) => r.pass), results };
}
