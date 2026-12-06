/**
 * 输入单元的比较、互斥判定与轴的施密特触发器。
 */
import type { AxisUnit, InputUnit } from './types.ts';

/** 输入单元的稳定字符串键，用于集合与映射。 */
export function unitKey(u: InputUnit): string {
  if (u.kind === 'button') return `btn:${u.code}`;
  return `axis:${u.axis}:${u.direction}`;
}

/** 两个输入单元是否指向同一个物理输入方向（忽略阈值差异）。 */
export function sameUnit(a: InputUnit, b: InputUnit): boolean {
  return unitKey(a) === unitKey(b);
}

/**
 * 两个单元是否互斥（不可能同时激活）。
 * 同一轴的相反方向由轴值互斥；同方向的两个单元阈值不同也可以同时成立，不算互斥。
 */
export function isMutuallyExclusive(a: InputUnit, b: InputUnit): boolean {
  return (
    a.kind === 'axis' &&
    b.kind === 'axis' &&
    a.axis === b.axis &&
    a.direction !== b.direction
  );
}

function formatRange(lo: number, hi: number, loOpen = false, hiOpen = false): string {
  const f = (n: number) => n.toFixed(2);
  return `${loOpen ? '(' : '['}${f(lo)}, ${f(hi)}${hiOpen ? ')' : ']'}`;
}

/** 轴单元激活时方向化轴值 x = direction * value 需落入的区间。 */
export function activeRange(u: AxisUnit): string {
  return formatRange(u.activateThreshold, 1);
}

/** 迟滞保持区间：松开阈值之上、启用阈值之下。 */
export function hysteresisRange(u: AxisUnit): string {
  const lo = Math.min(u.releaseThreshold, u.activateThreshold);
  const hi = Math.max(u.releaseThreshold, u.activateThreshold);
  return formatRange(lo, hi, true, true);
}

/**
 * 单轴方向的施密特触发器，带迟滞。
 * 输入的是方向化轴值 x = direction * rawValue，范围 [-1, 1]。
 */
export class SchmittAxis {
  active = false;
  private readonly activateThreshold: number;
  private readonly releaseThreshold: number;

  constructor(activateThreshold: number, releaseThreshold: number) {
    this.activateThreshold = activateThreshold;
    this.releaseThreshold = releaseThreshold;
    if (!(activateThreshold > releaseThreshold)) {
      throw new Error(
        `activateThreshold (${activateThreshold}) 必须严格大于 releaseThreshold (${releaseThreshold})`,
      );
    }
    if (activateThreshold > 1 || releaseThreshold < 0) {
      throw new Error('轴阈值必须位于 [0, 1] 区间内');
    }
  }

  /** 喂入方向化轴值，返回激活状态是否发生变化。 */
  update(x: number): boolean {
    const before = this.active;
    if (!this.active && x >= this.activateThreshold) this.active = true;
    else if (this.active && x <= this.releaseThreshold) this.active = false;
    return before !== this.active;
  }

  /** 设备断开等场景下强制复位。 */
  reset(): boolean {
    const before = this.active;
    this.active = false;
    return before;
  }
}
