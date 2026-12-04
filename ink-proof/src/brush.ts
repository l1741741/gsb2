/**
 * 压感 + 速度驱动的笔宽模型。
 *
 * 设计目标（对应任务要求 2）：
 * - 停顿后缓慢掉头：停顿处速度趋近 0，宽度只由压力决定，不会出现除零/NaN；
 * - 压力为 0：宽度回落到用户设置的最小宽度（可为 0），边缘依然连续；
 * - 连续重复点：先把重合点编成游程，速度基线跨过整个重复游程，不产生零除；
 * - 极稀疏采样：速度用跨游程的中心差分估计，宽度按端点值给出，交给
 *   Ribbon 样条在几何层补间，不会因点少而断裂。
 *
 * 所有宽度单位都是文档像素，与显示缩放 / 导出倍率无关。
 * 本模块是纯函数，同样输入必然同样输出——确定性回放的基础。
 */

import type { BrushSettings, InkStroke } from './types.js';
import { clamp, clamp01 } from './types.js';

export interface WidthProfile {
  /** 与 stroke.points 等长的逐点笔宽（文档像素） */
  widths: number[];
  /** 逐点估计速度（文档像素/秒），供诊断显示 */
  speeds: number[];
}

interface Run {
  /** 游程内第一个点下标 */
  start: number;
  /** 游程内最后一个点下标 */
  end: number;
  x: number;
  y: number;
}

const EPS_POS = 1e-6;

export function computeWidthProfile(
  stroke: InkStroke,
  canvas: { width: number; height: number },
  s: BrushSettings,
): WidthProfile {
  const n = stroke.points.length;
  const widths = new Array<number>(n).fill(s.maxWidth * 0.5);
  const speeds = new Array<number>(n).fill(0);
  if (n === 0) return { widths, speeds };

  const X = (i: number) => stroke.points[i]!.x * canvas.width;
  const Y = (i: number) => stroke.points[i]!.y * canvas.height;

  // 连续重合位置游程（停顿/重复采集）
  const runs: Run[] = [];
  for (let i = 0; i < n; i++) {
    const x = X(i);
    const y = Y(i);
    const lastRun = runs[runs.length - 1];
    if (lastRun && Math.hypot(x - lastRun.x, y - lastRun.y) <= EPS_POS) {
      lastRun.end = i;
    } else {
      runs.push({ start: i, end: i, x, y });
    }
  }
  const runOf = new Array<number>(n);
  runs.forEach((r, ri) => {
    for (let i = r.start; i <= r.end; i++) runOf[i] = ri;
  });

  for (let i = 0; i < n; i++) {
    const ri = runOf[i]!;
    const run = runs[ri]!;
    // 速度基线：前一游程末点 → 后一游程首点（跨停顿/重复簇）
    const jPrev = ri > 0 ? runs[ri - 1]!.end : -1;
    const jNext = ri < runs.length - 1 ? runs[ri + 1]!.start : -1;

    let v = 0;
    if (jPrev >= 0 && jNext >= 0) {
      const dt = stroke.points[jNext]!.t - stroke.points[jPrev]!.t;
      const d = Math.hypot(X(jNext) - X(jPrev), Y(jNext) - Y(jPrev));
      if (dt > 0 && d > EPS_POS) v = (d / dt) * 1000; // px/ms -> px/s
    } else if (jPrev >= 0) {
      const dt = stroke.points[i]!.t - stroke.points[jPrev]!.t;
      const d = Math.hypot(X(i) - X(jPrev), Y(i) - Y(jPrev));
      if (dt > 0 && d > EPS_POS) v = (d / dt) * 1000;
    } else if (jNext >= 0) {
      const dt = stroke.points[jNext]!.t - stroke.points[i]!.t;
      const d = Math.hypot(X(jNext) - X(i), Y(jNext) - Y(i));
      if (dt > 0 && d > EPS_POS) v = (d / dt) * 1000;
    }
    void run;
    speeds[i] = Number.isFinite(v) ? v : 0;

    const pressure = clamp01(stroke.points[i]!.p);
    const pressureWidth =
      s.minWidth + (s.maxWidth - s.minWidth) * Math.pow(pressure, Math.max(0.05, s.pressureGamma));

    const speedNorm = clamp(speeds[i]! / Math.max(1, s.speedRef), 0, 1);
    // 速度响应：高速减细；0.8 次幂让中低速也有温和变化
    const speedFactor = 1 - clamp01(s.speedResponse) * Math.pow(speedNorm, 0.8);

    let w = pressureWidth * speedFactor;
    if (!Number.isFinite(w)) w = s.maxWidth * 0.5;
    widths[i] = clamp(w, 0, s.maxWidth);
  }

  // 时间维宽度平滑：向三点加权均值混合，端点用钳制邻居
  const smooth = clamp01(s.widthSmoothing);
  if (smooth > 0) {
    for (let i = 0; i < n; i++) {
      const wm = widths[Math.max(0, i - 1)]!;
      const w0 = widths[i]!;
      const wp = widths[Math.min(n - 1, i + 1)]!;
      const avg = (wm + 2 * w0 + wp) / 4;
      widths[i] = clamp(w0 + (avg - w0) * smooth, 0, s.maxWidth);
    }
  }
  return { widths, speeds };
}
