/**
 * 周期时序的纯函数：移动台面在任意时刻的矩形坐标、挡板启用判定。
 * 搜索预计算与浏览器绘制都调用这里，保证“报告 / 回放 / 画面”时序一致。
 */

import type { BarrierSchedule, MotionMode, PlatformMotion } from './types.js';

export function mod(n: number, m: number): number {
  return ((n % m) + m) % m;
}

/**
 * 周期运动在时刻 t（秒）的轴坐标（像素，浮点）。
 * range = [a, b]（a <= b，坐标值；y 向下时 b 是更低的位置）。
 * phase 为秒偏移：u = mod(t + phase, period)。
 * - sine：t + phase = 0 时位于 b（极端、速度为 0），半个周期后到 a；
 * - pingpong：t + phase = 0 时位于 a，三角波往返。
 */
export function motionCoordinate(motion: PlatformMotion, t: number): number {
  const [a, b] = motion.range;
  const period = motion.period;
  const phase = motion.phase ?? 0;
  const mode: MotionMode = motion.mode ?? 'sine';
  const u = mod(t + phase, period) / period; // [0,1)
  if (mode === 'pingpong') {
    const tri = u < 0.5 ? u * 2 : 2 - u * 2; // 0 -> 1 -> 0
    return a + (b - a) * tri;
  }
  // sine：cos(0)=1 -> b；cos(pi)=-1 -> a
  const k = 0.5 + 0.5 * Math.cos(2 * Math.PI * u); // 1 -> 0 -> 1
  return a + (b - a) * k;
}

/** 挡板在时刻 t（秒）是否处于任一启用窗口内（半开区间） */
export function barrierActiveAt(schedule: BarrierSchedule, t: number): boolean {
  const phase = schedule.phase ?? 0;
  const u = mod(t + phase, schedule.period);
  return schedule.activeWindows.some((w) => u >= w.start && u < w.end);
}

/**
 * 判断调度窗口与时间区间 [t0, t1]（秒）是否有重叠。
 * 用于“一步之内挡板可能切换”的保守拦截。
 */
export function barrierActiveDuring(schedule: BarrierSchedule, t0: number, t1: number): boolean {
  // 把区间按周期切成若干段，逐段检查端点与窗口重叠；dt 远小于周期，
  // 但为了对任意参数稳健，这里用周期展开的窗口区间求交。
  const period = schedule.period;
  const phase = schedule.phase ?? 0;
  // 转换到调度本地坐标：本地时间 u = mod(t + phase, period)。
  // 把 [t0+phase, t1+phase] 展开为连续时间轴 T，窗口在 T 轴上是
  // 每周期重复的 [k*period + w.start, k*period + w.end)。
  const T0 = t0 + phase;
  const T1 = t1 + phase;
  const k0 = Math.floor(T0 / period) - 1;
  const k1 = Math.floor(T1 / period) + 1;
  for (let k = k0; k <= k1; k++) {
    for (const w of schedule.activeWindows) {
      const ws = k * period + w.start;
      const we = k * period + w.end;
      // 半开窗口与闭步区间只要有正长度重叠即可
      if (Math.min(T1, we) - Math.max(T0, ws) > 1e-12) return true;
    }
  }
  return false;
}
