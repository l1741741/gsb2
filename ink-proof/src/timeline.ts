/**
 * 时间轴 → 某一时刻的笔画前缀。
 *
 * 回放不依赖增量绘制，也不依赖 rAF 频率：任意时刻 T 的画面都由
 * 「T 之前的全部采样点 + 所在线段上的插值笔头」唯一决定。
 * 因此拖回同一时刻、逐帧步进、或在不同刷新率下播放，得到的几何完全一致，
 * 不会因为跳帧而缺段（最坏情况只是少画若干中间帧，终态/任意 T 都完整）。
 */

import type { InkStroke } from './types.js';
import { lerp } from './types.js';
import type { DocPoint } from './geometry.js';

export interface StrokeClip {
  stroke: InkStroke;
  /** 文档像素坐标的控制点列（含插值笔头），供 Ribbon / 分段渲染 */
  center: DocPoint[];
  /** T 是否已经覆盖整笔（含末点） */
  complete: boolean;
}

function toDoc(p: { x: number; y: number }, canvas: { width: number; height: number }): { x: number; y: number } {
  return { x: p.x * canvas.width, y: p.y * canvas.height };
}

/**
 * 裁剪单笔到时刻 T。T 早于首点返回 null（该笔尚不可见）。
 * widths 与 stroke.points 等长（来自 computeWidthProfile）。
 */
export function clipStrokeAtTime(
  stroke: InkStroke,
  widths: number[],
  canvas: { width: number; height: number },
  T: number,
): StrokeClip | null {
  const pts = stroke.points;
  const n = pts.length;
  if (n === 0) return null;
  if (T < pts[0]!.t) return null;

  // 最后一个 t <= T 的采样下标（时间戳已保证非递减）
  let i = 0;
  for (let k = 0; k < n; k++) {
    if (pts[k]!.t <= T) i = k;
    else break;
  }

  const center: DocPoint[] = [];
  for (let k = 0; k <= i; k++) {
    const d = toDoc(pts[k]!, canvas);
    center.push({ x: d.x, y: d.y, w: widths[k] ?? 0 });
  }

  // 整笔完成
  if (i === n - 1 || T >= pts[n - 1]!.t) {
    return { stroke, center, complete: true };
  }

  // 落在 i → i+1 之间：按时间线性插值出笔头（位置与笔宽同步插值）
  const a = pts[i]!;
  const b = pts[i + 1]!;
  const dt = b.t - a.t;
  const u = dt > 0 ? Math.min(1, Math.max(0, (T - a.t) / dt)) : 1;
  const da = toDoc(a, canvas);
  const db = toDoc(b, canvas);
  center.push({
    x: lerp(da.x, db.x, u),
    y: lerp(da.y, db.y, u),
    w: lerp(widths[i] ?? 0, widths[i + 1] ?? widths[i] ?? 0, u),
  });
  return { stroke, center, complete: false };
}
