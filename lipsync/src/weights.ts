import type { ClosureWindow, LipTrack, PoseBlend } from './types.js';
import { smoothstep, WEIGHT_EPSILON } from './time.js';

/**
 * 单个音节的时间包络：
 * - [start - T, start]  缓动淡入
 * - [start, end]        平台（权重 1）
 * - [end, end + T]      缓动淡出
 * 短片段的淡入淡出会交叠，交叠区由归一化形成交叉渐变，而不是硬切。
 */
export function envelopeAt(
  timeMs: number,
  startMs: number,
  endMs: number,
  transitionMs: number,
): number {
  if (timeMs < startMs - transitionMs || timeMs > endMs + transitionMs) return 0;
  if (timeMs >= startMs && timeMs <= endMs) return 1;
  if (timeMs < startMs) {
    return smoothstep((timeMs - (startMs - transitionMs)) / transitionMs);
  }
  return 1 - smoothstep((timeMs - endMs) / transitionMs);
}

/** 找到覆盖当前时刻的强制合唇窗；多个窗交叠时取中心最近的那个。 */
export function findClosureLock(timeMs: number, windows: ClosureWindow[]): ClosureWindow | null {
  let best: ClosureWindow | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const win of windows) {
    if (timeMs < win.startMs || timeMs > win.endMs) continue;
    const distance = Math.abs(timeMs - win.centerMs);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = win;
    }
  }
  return best;
}

function emptyWeights(track: LipTrack): Record<string, number> {
  const weights: Record<string, number> = {};
  for (const key of track.visemeKeys) weights[key] = 0;
  return weights;
}

/**
 * 轨道在任意毫秒时刻的口型权重（源时间坐标）。
 * 权重合计恒为 1：有包络时按包络归一化，停顿/轨道外回退中性表情。
 * 强制合唇窗内闭唇 viseme 权重恒为 1，即使相邻强开口音的包络延伸进来也被压过。
 */
export function sampleWeights(track: LipTrack, timeMs: number): Record<string, number> {
  const weights = emptyWeights(track);
  const lock = findClosureLock(timeMs, track.closureWindows);
  if (lock) {
    weights[lock.viseme] = 1;
    return weights;
  }

  const { transitionMs } = track.options;
  let total = 0;
  for (const seg of track.segments) {
    const e = envelopeAt(timeMs, seg.startMs, seg.endMs, transitionMs);
    if (e <= 0) continue;
    weights[seg.viseme] = (weights[seg.viseme] ?? 0) + e;
    total += e;
  }
  if (total <= WEIGHT_EPSILON) {
    weights[track.poseTable.neutral] = 1;
    return weights;
  }
  for (const key of track.visemeKeys) {
    weights[key] = (weights[key] ?? 0) / total;
  }
  return weights;
}

function dominantKey(weights: Record<string, number>): string {
  let key = '';
  let best = -1;
  for (const [k, v] of Object.entries(weights)) {
    if (v > best) {
      best = v;
      key = k;
    }
  }
  return key;
}

/** 权重 -> 面部姿势参数（对应表参数按权重线性混合）。 */
export function sampleBlend(track: LipTrack, timeMs: number): PoseBlend {
  const weights = sampleWeights(track, timeMs);
  const lock = findClosureLock(timeMs, track.closureWindows);
  let openness = 0;
  let rounded = 0;
  let width = 0;
  for (const key of track.visemeKeys) {
    const w = weights[key] ?? 0;
    const pose = track.poseTable.poses[key];
    if (!pose) continue;
    openness += pose.openness * w;
    rounded += pose.rounded * w;
    width += pose.width * w;
  }
  if (lock) openness = 0;
  return {
    dominantViseme: dominantKey(weights),
    openness,
    rounded,
    width,
    closureLocked: lock !== null,
    weights,
  };
}
