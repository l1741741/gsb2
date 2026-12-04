/**
 * 导出：
 * - renderInkCanvas：按指定倍率把整幅（或某一时刻帧）渲染到离屏 canvas，
 *   位置与笔宽都在同一缩放变换下生成，倍率变化时严格成比例；
 * - exportPNG：导出透明背景 PNG（不画纸底/网格/标记等叠加层）；
 * - exportReplayJSON：导出本工具可重新打开回放的规范笔迹 JSON
 *   （含当前笔触设置快照）。
 */

import { renderFrame, DocumentLayerAllocator } from './render.js';
import { computeWidthProfile } from './brush.js';
import { serializeInkFile, timeRange } from './format.js';
import type { BrushSettings, InkFile } from './types.js';

export interface RenderToCanvasOptions {
  /** 倍率：1 = 文档原始尺寸（如 800x600），2/3/4 = 高清倍率 */
  scale: number;
  /** 导出时刻；缺省为整幅结束时刻（完整笔迹） */
  time?: number;
  /** 最大边长保护，超出则抛出 */
  maxSide?: number;
}

/** 把笔迹渲染到一块新的离屏 canvas（透明背景） */
export function renderInkCanvas(
  file: InkFile,
  brush: BrushSettings,
  opts: RenderToCanvasOptions,
): HTMLCanvasElement {
  const scale = Math.max(0.1, opts.scale);
  const maxSide = opts.maxSide ?? 12000;
  const width = Math.round(file.canvas.width * scale);
  const height = Math.round(file.canvas.height * scale);
  if (width > maxSide || height > maxSide) {
    throw new Error(`导出尺寸 ${width}x${height} 超过上限 ${maxSide}px，请降低倍率`);
  }
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { alpha: true });
  if (!ctx) throw new Error('无法创建导出 Canvas 2D 上下文');

  const time = opts.time ?? timeRange(file).end;
  const profiles = file.strokes.map((s) => computeWidthProfile(s, file.canvas, brush));
  renderFrame(ctx, file, {
    time,
    brush,
    deviceScale: scale,
    docToCss: scale,
    dpr: 1,
    decorations: false,
    profiles,
    layers: new DocumentLayerAllocator(),
  });
  return canvas;
}

export function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error('PNG 编码失败'));
    }, 'image/png');
  });
}

/** 触发浏览器下载（也可在自动化中替换为拦截） */
export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // 稍后释放，确保下载已开始
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export function timestampSlug(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** 导出透明 PNG（整幅或当前帧由 time 决定） */
export async function exportPng(
  file: InkFile,
  brush: BrushSettings,
  scale: number,
  baseName: string,
  time?: number,
): Promise<{ filename: string; width: number; height: number }> {
  const canvas = renderInkCanvas(file, brush, { scale, time });
  const blob = await canvasToPngBlob(canvas);
  const suffix = time === undefined ? 'full' : `t${Math.round(time)}`;
  const filename = `${baseName}-${canvas.width}x${canvas.height}-${suffix}.png`;
  downloadBlob(blob, filename);
  return { filename, width: canvas.width, height: canvas.height };
}

/** 导出可重放笔迹 JSON */
export function exportReplayJson(file: InkFile, brush: BrushSettings, baseName: string): string {
  const text = serializeInkFile(file, brush);
  const blob = new Blob([text], { type: 'application/json;charset=utf-8' });
  const filename = `${baseName}-replay.json`;
  downloadBlob(blob, filename);
  return filename;
}
