// 帧渲染：逐像素走 composite 管线，写入 RGBA 缓冲，叠加超限标记/层数热力，并汇总统计。
import { Bvh } from './bvh.js';
import { computePixelRay, clampByte } from './composite.js';
import { rayForPixel } from './math.js';
import type {
  PixelResult,
  RenderOptions,
  RenderResult,
  RenderStats,
} from './types.js';

const yieldToEventLoop = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** 层数热力配色（透明层数 -> 叠加色）。0 层不着色。 */
export function heatColor(count: number): [number, number, number] | null {
  if (count <= 0) return null;
  const palette: Array<[number, number, number]> = [
    [90, 190, 255], // 1 层：青
    [90, 220, 140], // 2 层：绿
    [255, 220, 70], // 3 层：黄
    [255, 150, 40], // 4 层：橙
    [255, 70, 70], // 5 层：红
    [230, 40, 200], // >=6 层：品红
  ];
  return palette[Math.min(count - 1, palette.length - 1)];
}

/** 对已合成像素施加可视化叠加；返回写入的 RGB（alpha 恒 255）。 */
function applyOverlay(
  r: PixelResult,
  x: number,
  y: number,
  overlay: RenderOptions['overlay'],
  cap: number,
): [number, number, number] {
  const [cr, cg, cb] = r.finalRGBA;
  if (overlay === 'overcap' && r.overCap) {
    // 斜条纹警告标记：条纹上用高饱和品红，条纹间隙保留 78% 原画面 + 22% 警告色。
    const stripe = ((x - y) % 12 + 12) % 12 < 4;
    const warn: [number, number, number] = [255, 45, 165];
    if (stripe) return warn;
    return [
      clampByte(cr * 0.78 + warn[0] * 0.22),
      clampByte(cg * 0.78 + warn[1] * 0.22),
      clampByte(cb * 0.78 + warn[2] * 0.22),
    ];
  }
  if (overlay === 'heat') {
    const c = heatColor(r.transparentLayerCount);
    if (c) {
      const k = r.transparentLayerCount > cap ? 0.62 : 0.45;
      return [
        clampByte(cr * (1 - k) + c[0] * k),
        clampByte(cg * (1 - k) + c[1] * k),
        clampByte(cb * (1 - k) + c[2] * k),
      ];
    }
  }
  return [cr, cg, cb];
}

/**
 * 渲染整帧。分块（按行批）让出事件循环，支持进度回调与取消令牌。
 * 注意：无论 cap 是多少，所有命中层都参与合成；cap 只决定告警标记与统计。
 */
export async function renderFrame(
  scene: import('./types.js').LoadedScene,
  bvh: Bvh,
  opts: RenderOptions,
): Promise<RenderResult> {
  const t0 = performanceNow();
  const { width: W, height: H } = opts;
  const data = new Uint8ClampedArray(W * H * 4);
  const histogram: number[] = new Array(64).fill(0);
  let rawHitCount = 0;
  let maxTransparent = 0;
  let overCapPixels = 0;
  let overCapMax = 0;
  let cancelled = false;
  const ROW_BATCH = 8;

  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const ray = rayForPixel(opts.camera, W, H, x, y);
      const r = computePixelRay(scene, bvh, ray, x, y, {
        mergeEps: opts.mergeEps,
        mergeSameMaterial: opts.mergeSameMaterial,
        cap: opts.cap,
        backgroundOverride: opts.backgroundOverride,
      });
      rawHitCount += r.rawHits.length;
      const tc = r.transparentLayerCount;
      if (tc >= histogram.length) {
        histogram.push(...new Array(tc - histogram.length + 1).fill(0));
      }
      histogram[tc]++;
      if (tc > maxTransparent) maxTransparent = tc;
      if (r.overCap) {
        overCapPixels++;
        if (tc > overCapMax) overCapMax = tc;
      }
      const [or, og, ob] = applyOverlay(r, x, y, opts.overlay, opts.cap);
      const i = (y * W + x) * 4;
      data[i] = or;
      data[i + 1] = og;
      data[i + 2] = ob;
      data[i + 3] = 255;
    }
    if ((y + 1) % ROW_BATCH === 0 || y === H - 1) {
      opts.onProgress?.((y + 1) / H);
      if (opts.isCancelled?.()) {
        cancelled = true;
        break;
      }
      await yieldToEventLoop();
    }
  }

  const stats: RenderStats = {
    width: W,
    height: H,
    pixelCount: W * H,
    triangleCount: scene.triangles.length,
    rawHitCount,
    maxTransparentLayers: maxTransparent,
    layerHistogram: histogram.slice(0, maxTransparent + 1),
    overCapPixels,
    overCapMaxLayers: overCapMax,
    renderMs: performanceNow() - t0,
    cancelled,
  };
  return { width: W, height: H, data, stats };
}

/** 单像素检查：与渲染同一套射线映射与管线，保证拾取结果与画面一致。 */
export function inspectPixel(
  scene: import('./types.js').LoadedScene,
  bvh: Bvh,
  opts: RenderOptions,
  px: number,
  py: number,
): PixelResult {
  const W = opts.width;
  const H = opts.height;
  const x = Math.max(0, Math.min(W - 1, Math.floor(px)));
  const y = Math.max(0, Math.min(H - 1, Math.floor(py)));
  const ray = rayForPixel(opts.camera, W, H, x, y);
  return computePixelRay(scene, bvh, ray, x, y, {
    mergeEps: opts.mergeEps,
    mergeSameMaterial: opts.mergeSameMaterial,
    cap: opts.cap,
    backgroundOverride: opts.backgroundOverride,
  });
}

/** Node 环境没有 performance 全局时的回退。 */
function performanceNow(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}
