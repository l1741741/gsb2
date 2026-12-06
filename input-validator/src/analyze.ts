/**
 * 静态分析：在不运行回放的前提下回答两个问题：
 *  1. 哪些不同动作可能同时生效，而组合优先规则无法消歧；
 *  2. 哪些绑定在全部可达状态里都无法触发。
 *
 * 状态空间由配置里的状态转换边枚举（BFS），天然覆盖叠加状态，
 * 例如 [explore, quickWheel] 这样的状态栈。
 */
import type {
  AnalysisReport,
  AxisObservation,
  Binding,
  ConflictFinding,
  InputConfig,
  UnreachableFinding,
} from './types.ts';
import { isMutuallyExclusive, unitKey, activeRange, hysteresisRange } from './primitives.ts';
import {
  chordUnsatisfiableReason,
  isStrictSuperset,
  sameChord,
  sharedUnits,
} from './chords.ts';
import { normalizeConfig } from './normalize.ts';

const MAX_STACKS = 256;
const MAX_DEPTH = 10;

/** 复制引擎的资格判定：绑定的某个所属状态在栈中，且栈中没有任何层遮挡其动作。 */
function eligibleOnStack(config: InputConfig, b: Binding, stack: string[]): boolean {
  if (!b.states.some((s) => stack.includes(s))) return false;
  for (const stateName of stack) {
    const def = config.states.find((s) => s.name === stateName);
    if (def?.blockedActions?.includes(b.action)) return false;
  }
  return true;
}

/** 枚举状态机可达的全部状态栈。 */
export function enumerateStacks(config: InputConfig): { stacks: string[][]; truncated: boolean } {
  const start = [config.initialState];
  const seen = new Set<string>([stackKey(start)]);
  const stacks: string[][] = [start];
  let truncated = false;

  for (let head = 0; head < stacks.length; head++) {
    const stack = stacks[head]!;
    const top = stack[stack.length - 1]!;
    for (const edge of config.transitions) {
      if (edge.from !== top) continue;
      let next: string[] | null = null;
      if (edge.op === 'push') next = [...stack, edge.to];
      else if (edge.op === 'replace') next = [...stack.slice(0, -1), edge.to];
      else next = stack.length > 1 ? stack.slice(0, -1) : null;

      if (!next || next.length > MAX_DEPTH) continue;
      const k = stackKey(next);
      if (!seen.has(k)) {
        seen.add(k);
        if (stacks.length >= MAX_STACKS) {
          truncated = true;
          continue;
        }
        stacks.push(next);
      }
    }
  }
  return { stacks, truncated };
}

function stackKey(stack: string[]): string {
  return stack.join('>');
}

/** 两个绑定的单元合并后是否仍可同时满足（跨组合的轴反向互斥检查）。 */
function unionSatisfiable(a: Binding, b: Binding): boolean {
  const units = [...a.chord, ...b.chord];
  for (let i = 0; i < units.length; i++) {
    for (let j = i + 1; j < units.length; j++) {
      if (isMutuallyExclusive(units[i]!, units[j]!)) return false;
    }
  }
  return true;
}

export function analyze(input: InputConfig): AnalysisReport {
  const { config, errors } = normalizeConfig(input);
  const report: AnalysisReport = { schemaErrors: errors, conflicts: [], unreachable: [] };
  if (!config.states.some((s) => s.name === config.initialState)) return report;

  const { stacks, truncated } = enumerateStacks(config);
  if (truncated) {
    report.schemaErrors.push(`可达状态栈超过 ${MAX_STACKS} 个，枚举被截断，结论可能不完整`);
  }
  const reachableStateNames = new Set(stacks.flat());
  const knownStates = new Set(config.states.map((s) => s.name));

  // ---- 不可触发绑定 ----
  for (const b of config.bindings) {
    const chordReason = chordUnsatisfiableReason(b.chord);
    if (chordReason) {
      report.unreachable.push({
        type: 'unreachable-binding',
        bindingId: b.id,
        action: b.action,
        reason: 'unsatisfiable-chord',
        detail: chordReason,
        observable: b.chord.map((u) => unitKey(u)),
      });
      continue;
    }
    if (b.states.some((s) => !knownStates.has(s))) {
      const unknown = b.states.filter((s) => !knownStates.has(s));
      report.unreachable.push({
        type: 'unreachable-binding',
        bindingId: b.id,
        action: b.action,
        reason: 'state-unreachable',
        detail: `引用了未声明的状态：[${unknown.join(', ')}]`,
        observable: [`已声明状态：[${[...knownStates].join(', ')}]`],
      });
      continue;
    }
    const stateOk = b.states.some((s) => reachableStateNames.has(s));
    if (!stateOk) {
      report.unreachable.push({
        type: 'unreachable-binding',
        bindingId: b.id,
        action: b.action,
        reason: 'state-unreachable',
        detail: `所属状态 [${b.states.join(', ')}] 均不在状态机可达范围内，可达状态：[${[...reachableStateNames].join(', ')}]`,
        observable: [`可达状态栈：${stacks.map(stackKey).join(' | ')}`],
      });
      continue;
    }
    const eligibleStacks = stacks.filter((s) => eligibleOnStack(config, b, s));
    if (eligibleStacks.length === 0) {
      report.unreachable.push({
        type: 'unreachable-binding',
        bindingId: b.id,
        action: b.action,
        reason: 'always-blocked',
        detail: `动作 ${b.action} 在每个包含其所属状态的可达栈中，都被栈中某层的 blockedActions 遮挡`,
        observable: stacks
          .filter((s) => b.states.some((st) => s.includes(st)))
          .map((s) => `栈 ${stackKey(s)} 上被遮挡`),
      });
    }
  }

  const live = config.bindings.filter(
    (b) => !report.unreachable.some((f) => f.bindingId === b.id),
  );

  // ---- 歧义冲突：不同动作、共享输入、且组合优先规则无法消歧 ----
  for (let i = 0; i < live.length; i++) {
    for (let j = i + 1; j < live.length; j++) {
      const a = live[i]!;
      const b = live[j]!;
      if (a.action === b.action) continue;
      if (sharedUnits(a.chord, b.chord).length === 0) continue;
      // 组合优先规则可以消歧的对子（严格超集/真子集）不算歧义；
      // 同组合（equal）不在此列——它们会同时触发两个不同动作。
      if (isStrictSuperset(a.chord, b.chord) || isStrictSuperset(b.chord, a.chord)) continue;
      if (!unionSatisfiable(a, b)) continue;

      const reachableStacks = stacks.filter(
        (s) => eligibleOnStack(config, a, s) && eligibleOnStack(config, b, s),
      );
      if (reachableStacks.length === 0) continue;

      const relation = sameChord(a.chord, b.chord) ? 'equal' : 'partial-overlap';
      const witnessStack = reachableStacks[0]!;
      const union = [...a.chord, ...b.chord];
      const seen = new Set<string>();
      const buttons: string[] = [];
      const axes: AxisObservation[] = [];
      for (const u of union) {
        const k = unitKey(u);
        if (seen.has(k)) continue;
        seen.add(k);
        if (u.kind === 'button') {
          buttons.push(u.code);
        } else {
          axes.push({
            axis: u.axis,
            direction: u.direction,
            activateThreshold: u.activateThreshold,
            releaseThreshold: u.releaseThreshold,
            activeRange: activeRange(u),
            hysteresisRange: hysteresisRange(u),
          });
        }
      }

      const finding: ConflictFinding = {
        type: 'ambiguous-actions',
        actions: [a.action, b.action],
        bindings: [a.id, b.id],
        sharedUnits: sharedUnits(a.chord, b.chord).map(unitKey),
        relation,
        reachableStacks,
        witness: { stack: witnessStack, buttons, axes },
      };
      report.conflicts.push(finding);
    }
  }

  return report;
}
