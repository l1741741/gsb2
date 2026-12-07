export const MS_PER_SECOND = 1000;
export const WEIGHT_EPSILON = 1e-9;

export function finiteNumber(value: number, name: string): number {
  if (!Number.isFinite(value)) {
    throw new TypeError(`${name} 必须是有限数值，收到: ${String(value)}`);
  }
  return value;
}

export function nonNegativeNumber(value: number, name: string): number {
  finiteNumber(value, name);
  if (value < 0) {
    throw new RangeError(`${name} 不能为负，收到: ${value}`);
  }
  return value;
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** 帧号 -> 该帧的采样时间（毫秒）。全工程唯一的帧时间换算规则。 */
export function frameToMs(frame: number, fps: number): number {
  return (frame * MS_PER_SECOND) / fps;
}

/** 毫秒 -> 覆盖该时刻的帧号（向下取整）。 */
export function msToFrameFloor(timeMs: number, fps: number): number {
  return Math.floor((timeMs * fps) / MS_PER_SECOND);
}

/** smoothstep 缓动，x 已被约束在 0..1。 */
export function smoothstep(x: number): number {
  const t = clamp(x, 0, 1);
  return t * t * (3 - 2 * t);
}

export function roundTo(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}
