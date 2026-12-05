import type { Vec2, WindPeriod } from './types.ts';

/**
 * 计算某时刻的风加速度。
 *
 * 阵风只由「种子 + 时刻」决定的确定性正弦叠加构成，不读取任何每步随机数，
 * 因此补帧、跳转后重建或在不同帧率下播放都会得到完全一致的风力序列。
 */
export function windAccelerationAt(periods: WindPeriod[], time: number, seed: number): Vec2 {
  for (const period of periods) {
    if (time < period.start || time >= period.end) continue;
    if (period.gustAmplitude === 0 || period.gustFrequency === 0) {
      return { ...period.base };
    }
    const phase1 = seed % 1000;
    const phase2 = (seed * 7 + 31) % 1000;
    const wave =
      0.65 * Math.sin(2 * Math.PI * period.gustFrequency * time + phase1) +
      0.35 * Math.sin(2 * Math.PI * period.gustFrequency * 1.73 * time + phase2);
    return {
      x: period.base.x + period.gustAmplitude * wave,
      y: period.base.y + period.gustAmplitude * 0.15 * wave,
    };
  }
  return { x: 0, y: 0 };
}
