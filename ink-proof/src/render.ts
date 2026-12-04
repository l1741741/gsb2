/**
 * 帧渲染器：给定文件、笔触设置与时刻 T，把完整画面画到一个 Canvas 2D 上下文。
 *
 * 关键合成策略（对应任务要求 3）：
 * - ribbon 模式下，每一笔先以「不透明墨色」画到自己的离屏图层，
 *   再以 settings.inkAlpha 整体 source-over 合成到主画布。
 *   因此同一笔内部即使自交，交叉区域在图层里已是几何并集，
 *   不会按叠盖次数重复变深；
 * - 不同笔画按 file.strokes 顺序逐笔合成，后一笔压在前一笔之上，
 *   两个独立笔触相盖时保留真实的叠墨顺序与加深效果；
 * - segments 是对照管线：逐段四边形以 globalAlpha 直接填充主画布，
 *   会复现接缝尖角与交叉累积加深，仅供校样对照，导出不使用它。
 *
 * 渲染是 T 的纯函数：不保留任何增量绘制状态，回放/拖拽/导出走同一入口。
 */

import type { BrushSettings, InkFile, OverlayOptions } from './types.js';
import { computeWidthProfile, type WidthProfile } from './brush.js';
import { clipStrokeAtTime } from './timeline.js';
import {
  buildRibbonOutline,
  buildSegmentQuads,
  densifySpline,
  tracePolygon,
  traceQuad,
  type DocPoint,
} from './geometry.js';
import { ISSUE_COLORS, type FileAnalysis, type IssueMarker } from './issues.js';

export interface InkLayer {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
}

export interface LayerAllocator {
  acquire(width: number, height: number): InkLayer;
  release(layer: InkLayer): void;
}

/** 浏览器环境的离屏图层池（复用单张图层即可，逐笔合成后立即归还） */
export class DocumentLayerAllocator implements LayerAllocator {
  private pool: HTMLCanvasElement[] = [];

  acquire(width: number, height: number): InkLayer {
    let canvas = this.pool.pop();
    if (!canvas) {
      canvas = document.createElement('canvas');
    }
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('无法创建离屏 Canvas 2D 上下文');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, width, height);
    return { canvas, ctx };
  }

  release(layer: InkLayer): void {
    this.pool.push(layer.canvas);
  }
}

export interface RenderFrameOptions {
  /** 回放时刻（毫秒，全局时间轴） */
  time: number;
  brush: BrushSettings;
  /** 文档像素 → 主画布 backing 像素 的总缩放（屏幕=docToCss*dpr；导出=倍率） */
  deviceScale: number;
  /** 文档像素 → CSS 像素（屏幕视图缩放；导出时等于 deviceScale） */
  docToCss?: number;
  /** CSS 像素 → backing 像素（屏幕 dpr；导出为 1） */
  dpr?: number;
  overlays?: OverlayOptions;
  /** 预计算的体检分析（屏幕每帧复用）；不传则不画问题标记 */
  analysis?: FileAnalysis | null;
  /** 是否绘制屏幕叠加装饰（采样点/网格/标记）。导出传 false */
  decorations?: boolean;
  /** 预计算笔宽 profile（与 strokes 对齐）；不传则现场计算 */
  profiles?: WidthProfile[];
  /** 离屏图层分配器；Node 测试可注入 recording 实现 */
  layers?: LayerAllocator;
}

interface PreparedStroke {
  index: number;
  clip: ReturnType<typeof clipStrokeAtTime>;
  profile: WidthProfile;
}

function prepareStrokes(file: InkFile, opts: RenderFrameOptions): PreparedStroke[] {
  const prepared: PreparedStroke[] = [];
  file.strokes.forEach((stroke, index) => {
    const profile = opts.profiles?.[index] ?? computeWidthProfile(stroke, file.canvas, opts.brush);
    const clip = clipStrokeAtTime(stroke, profile.widths, file.canvas, opts.time);
    if (clip) prepared.push({ index, clip, profile });
  });
  return prepared;
}

/** 画稳定 Ribbon 单笔到给定上下文（坐标系应为文档坐标变换） */
export function paintRibbonStroke(ctx: CanvasRenderingContext2D, center: DocPoint[], color: string): void {
  if (center.length === 0) return;
  const dense = densifySpline(center);
  const outline = buildRibbonOutline(dense);
  ctx.fillStyle = color;
  ctx.beginPath();
  tracePolygon(ctx, outline);
  ctx.fill();
}

/** 画对照模式的逐段四边形（每个四边形独立填充，保留 alpha 累积） */
export function paintSegmentStroke(ctx: CanvasRenderingContext2D, center: DocPoint[], color: string, alpha: number): void {
  const quads = buildSegmentQuads(center);
  ctx.fillStyle = color;
  ctx.globalAlpha = alpha;
  for (const q of quads) {
    ctx.beginPath();
    traceQuad(ctx, q);
    ctx.fill();
  }
  // 单点笔：画圆斑，避免对照模式下点按不可见
  const dedup = center;
  if (quads.length === 0 && dedup.length > 0) {
    const p = dedup[dedup.length - 1]!;
    ctx.beginPath();
    ctx.arc(p.x, p.y, Math.max(0.5, p.w / 2), 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.globalAlpha = 1;
}

/**
 * 渲染一帧。调用前主上下文的画布尺寸应已确定；本函数负责清屏与变换。
 */
export function renderFrame(
  main: CanvasRenderingContext2D,
  file: InkFile,
  opts: RenderFrameOptions,
): void {
  const k = opts.deviceScale;
  const docToCss = opts.docToCss ?? k;
  const dpr = opts.dpr ?? 1;
  const decorations = opts.decorations ?? false;
  const overlays: OverlayOptions = opts.overlays ?? { points: false, polyline: false, issues: false, grid: false };
  const allocator = opts.layers ?? (typeof document !== 'undefined' ? new DocumentLayerAllocator() : null);

  // 清屏（backing 像素空间）
  main.setTransform(1, 0, 0, 1, 0, 0);
  main.clearRect(0, 0, main.canvas.width, main.canvas.height);

  // 墨迹阶段：文档坐标 → backing
  main.setTransform(k, 0, 0, k, 0, 0);

  const prepared = prepareStrokes(file, opts);

  if (opts.brush.pipeline === 'ribbon') {
    if (!allocator) throw new Error('ribbon 管线需要 LayerAllocator（浏览器默认提供，测试请注入）');
    for (const item of prepared) {
      const strokeColor = item.clip!.stroke.color ?? opts.brush.inkColor;
      const layer = allocator.acquire(main.canvas.width, main.canvas.height);
      try {
        layer.ctx.setTransform(k, 0, 0, k, 0, 0);
        paintRibbonStroke(layer.ctx, item.clip!.center, strokeColor);
        // 整笔图层一次性按不透明度合成 → 笔内自交不重复加深
        main.save();
        main.setTransform(1, 0, 0, 1, 0, 0);
        main.globalAlpha = opts.brush.inkAlpha;
        main.drawImage(layer.canvas, 0, 0);
        main.restore();
      } finally {
        allocator.release(layer);
      }
    }
  } else {
    // 对照管线：直接在主画布逐段填充（globalAlpha 由 paintSegmentStroke 管理）
    for (const item of prepared) {
      const strokeColor = item.clip!.stroke.color ?? opts.brush.inkColor;
      paintSegmentStroke(main, item.clip!.center, strokeColor, opts.brush.inkAlpha);
    }
  }

  if (decorations) {
    drawDecorations(main, file, opts, prepared, overlays, docToCss, dpr);
  }
}

/** 屏幕叠加：网格/边框（文档坐标）+ 采样点/折线/问题标记（CSS 像素坐标） */
function drawDecorations(
  main: CanvasRenderingContext2D,
  file: InkFile,
  opts: RenderFrameOptions,
  prepared: PreparedStroke[],
  overlays: OverlayOptions,
  docToCss: number,
  dpr: number,
): void {
  const W = file.canvas.width;
  const H = file.canvas.height;
  const k = opts.deviceScale;

  // ---- 网格与文档边框：仍在文档变换下，线宽换算到约 1 CSS px ----
  if (overlays.grid) {
    const lw = 1 / docToCss; // 用户单位线宽 × deviceScale = dpr backing px（约 1 CSS px）
    main.save();
    main.setTransform(k, 0, 0, k, 0, 0);
    main.lineWidth = lw;
    main.strokeStyle = 'rgba(30, 41, 59, 0.10)';
    main.beginPath();
    for (let x = 50; x < W; x += 50) {
      main.moveTo(x, 0);
      main.lineTo(x, H);
    }
    for (let y = 50; y < H; y += 50) {
      main.moveTo(0, y);
      main.lineTo(W, y);
    }
    main.stroke();
    main.lineWidth = 1.5 / docToCss;
    main.strokeStyle = 'rgba(15, 23, 42, 0.28)';
    main.strokeRect(0, 0, W, H);
    main.restore();
  }

  // ---- 以下元素使用 CSS 像素变换，尺寸不随缩放变得夸张 ----
  main.save();
  main.setTransform(dpr, 0, 0, dpr, 0, 0);

  const toCssX = (xDoc: number) => xDoc * docToCss;
  const toCssY = (yDoc: number) => yDoc * docToCss;

  // 原始采样折线（蓝色虚线），只画 T 之前的点
  if (overlays.polyline) {
    main.lineWidth = 1.2;
    main.strokeStyle = 'rgba(14, 165, 233, 0.9)';
    main.setLineDash([5, 4]);
    for (const item of prepared) {
      const pts = item.clip!.stroke.points.filter((p) => p.t <= opts.time);
      if (pts.length < 2) continue;
      main.beginPath();
      pts.forEach((p, i) => {
        const X = toCssX(p.x * W);
        const Y = toCssY(p.y * H);
        if (i === 0) main.moveTo(X, Y);
        else main.lineTo(X, Y);
      });
      main.stroke();
    }
    main.setLineDash([]);
  }

  // 问题标记（只显示当前时刻之前已出现的）
  if (overlays.issues && opts.analysis) {
    for (const m of opts.analysis.markers) {
      if (m.t > opts.time + 1) continue;
      drawIssueMarker(main, m, toCssX(m.x), toCssY(m.y));
    }
  }

  // 采样点
  if (overlays.points) {
    for (const item of prepared) {
      const pts = item.clip!.stroke.points.filter((p) => p.t <= opts.time);
      for (const p of pts) {
        const X = toCssX(p.x * W);
        const Y = toCssY(p.y * H);
        main.beginPath();
        main.arc(X, Y, 2.8, 0, Math.PI * 2);
        main.fillStyle = '#f59e0b';
        main.fill();
        main.lineWidth = 1;
        main.strokeStyle = 'rgba(255,255,255,0.95)';
        main.stroke();
      }
      // 回放笔头（插值位置）
      if (!item.clip!.complete) {
        const head = item.clip!.center[item.clip!.center.length - 1]!;
        const X = toCssX(head.x);
        const Y = toCssY(head.y);
        main.beginPath();
        main.arc(X, Y, 5.5, 0, Math.PI * 2);
        main.fillStyle = 'rgba(224, 82, 77, 0.35)';
        main.fill();
        main.lineWidth = 2;
        main.strokeStyle = '#e0524d';
        main.stroke();
      }
    }
  }

  main.restore();
}

function drawIssueMarker(ctx: CanvasRenderingContext2D, m: IssueMarker, X: number, Y: number): void {
  const color = ISSUE_COLORS[m.kind];
  ctx.save();
  // 外环
  ctx.beginPath();
  ctx.arc(X, Y, 9, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(255,255,255,0.55)';
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle = color;
  ctx.stroke();
  // 中心点
  ctx.beginPath();
  ctx.arc(X, Y, 2.4, 0, Math.PI * 2);
  ctx.fillStyle = color;
  ctx.fill();
  // 标签（白描边 + 彩色字）
  const label = m.label;
  ctx.font = '600 11px ui-sans-serif, system-ui, -apple-system, sans-serif';
  ctx.textBaseline = 'middle';
  const tx = X + 13;
  const ty = Y - 10;
  ctx.lineWidth = 3;
  ctx.strokeStyle = 'rgba(255,255,255,0.92)';
  ctx.strokeText(label, tx, ty);
  ctx.fillStyle = color;
  ctx.fillText(label, tx, ty);
  ctx.restore();
}
