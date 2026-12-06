/**
 * 组合（chord）之间的集合关系：子集、超集、共享单元与可满足性。
 * 阈值不参与身份判定——同轴同方向即视为同一输入，阈值差异在规范化阶段报错。
 */
import type { InputUnit } from './types.ts';
import { isMutuallyExclusive, sameUnit, unitKey } from './primitives.ts';

export function chordKeySet(chord: InputUnit[]): Set<string> {
  return new Set(chord.map(unitKey));
}

/** a 的所有单元都包含在 b 中。 */
export function isSubsetChord(a: InputUnit[], b: InputUnit[]): boolean {
  const bset = chordKeySet(b);
  return a.every((u) => bset.has(unitKey(u)));
}

/** a 严格包含 b（b 是 a 的真子集）。 */
export function isStrictSuperset(a: InputUnit[], b: InputUnit[]): boolean {
  if (a.length <= b.length) return false;
  return isSubsetChord(b, a);
}

/** 两个组合共享的输入单元（以 a 中的单元对象为准）。 */
export function sharedUnits(a: InputUnit[], b: InputUnit[]): InputUnit[] {
  const bset = chordKeySet(b);
  return a.filter((u) => bset.has(unitKey(u)));
}

export function sameChord(a: InputUnit[], b: InputUnit[]): boolean {
  return a.length === b.length && isSubsetChord(a, b);
}

/**
 * 组合本身是否可满足：
 * - 不允许重复单元；
 * - 同一轴的相反方向互斥，不可能同时激活。
 */
export function chordUnsatisfiableReason(chord: InputUnit[]): string | null {
  const seen = new Set<string>();
  for (const u of chord) {
    const k = unitKey(u);
    if (seen.has(k)) return `组合内存在重复输入单元 ${k}`;
    seen.add(k);
  }
  for (let i = 0; i < chord.length; i++) {
    for (let j = i + 1; j < chord.length; j++) {
      const a = chord[i]!;
      const b = chord[j]!;
      if (isMutuallyExclusive(a, b)) {
        return `同一轴 ${(a as { axis: string }).axis} 的相反方向无法同时激活`;
      }
      if (a.kind === 'axis' && b.kind === 'axis' && sameUnit(a, b)) {
        return `同一轴方向出现了两次`;
      }
    }
  }
  return null;
}
