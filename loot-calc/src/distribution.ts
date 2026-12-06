/**
 * 沿箱型序列做精确分布枚举：
 * - 每层维护“状态 -> 到达该状态的精确概率”，相同状态自动合并；
 * - 汇总每抽各奖励/抽空的边际概率、每组保底触发概率，并校验每层分布总和为 1；
 * - 输出终态装备组合（含计数与获得明细）及其概率。
 */
import { Fraction } from './fraction.js';
import {
  resolveDraw,
  stateKey,
  type EngineState,
} from './engine.js';
import type { ValidatedTable } from './validate.js';
import type { BoxDef, GroupDef, ScenarioInput } from './types.js';

export interface TerminalState {
  state: EngineState;
  probability: Fraction;
}

export interface DrawStepReport {
  /** 第几抽，从 1 开始。 */
  index: number;
  box: BoxDef;
  /** 该抽各发出项（奖励编号或抽空 null）的边际概率。 */
  outcomeProbabilities: Map<number | null, Fraction>;
  /** 该抽每个保底组实际触发的概率。 */
  groupPityProbabilities: Record<string, Fraction>;
  /** 该抽各保底组达到阈值（armed）的概率，无论是否有候选。 */
  groupArmedProbabilities: Record<string, Fraction>;
  /** 该抽前的状态分布（用于解释数字来源）。 */
  incomingStates: number;
  /** 该抽后的状态数。 */
  outgoingStates: number;
  /** 分布总和，恒应为 1。 */
  probabilitySum: Fraction;
}

export interface DistributionResult {
  steps: DrawStepReport[];
  terminals: TerminalState[];
  groupOrder: GroupDef[];
}

interface StateNode {
  state: EngineState;
  probability: Fraction;
}

export function computeDistribution(
  table: ValidatedTable,
  start: EngineState,
  scenario: ScenarioInput,
): DistributionResult {
  let layer: Map<string, StateNode> = new Map([
    [stateKey(start), { state: start, probability: Fraction.ONE }],
  ]);
  const steps: DrawStepReport[] = [];

  scenario.boxes.forEach((boxId, index) => {
    const box = table.boxIndex.get(boxId);
    if (!box) throw new Error(`内部错误：箱型 ${boxId} 未通过校验`);

    const outcomeAgg = new Map<number | null, Fraction>();
    const pityAgg: Record<string, Fraction> = {};
    const armedAgg: Record<string, Fraction> = {};
    for (const g of table.groups) {
      pityAgg[g.id] = Fraction.ZERO;
      armedAgg[g.id] = Fraction.ZERO;
    }
    let sum = Fraction.ZERO;
    const nextLayer = new Map<string, StateNode>();

    for (const node of layer.values()) {
      const resolution = resolveDraw(table, node.state, box);
      for (const g of resolution.pityArmed) {
        armedAgg[g.id] = (armedAgg[g.id] ?? Fraction.ZERO).add(node.probability);
      }
      for (const tr of resolution.transitions) {
        const joint = node.probability.mul(tr.probability);
        sum = sum.add(joint);

        const rid = tr.outcome.rewardId;
        const prevOutcome = outcomeAgg.get(rid) ?? Fraction.ZERO;
        outcomeAgg.set(rid, prevOutcome.add(joint));

        if (tr.outcome.triggeredGroup !== null) {
          const gid = tr.outcome.triggeredGroup;
          pityAgg[gid] = (pityAgg[gid] ?? Fraction.ZERO).add(joint);
        }

        const key = stateKey(tr.next);
        const existing = nextLayer.get(key);
        if (existing) {
          existing.probability = existing.probability.add(joint);
        } else {
          nextLayer.set(key, { state: cloneState(tr.next), probability: joint });
        }
      }
    }

    if (!sum.equals(Fraction.ONE)) {
      throw new Error(
        `第 ${index + 1} 抽分布总和为 ${sum.toFractionString()}，不等于 1`,
      );
    }
    steps.push({
      index: index + 1,
      box,
      outcomeProbabilities: outcomeAgg,
      groupPityProbabilities: pityAgg,
      groupArmedProbabilities: armedAgg,
      incomingStates: layer.size,
      outgoingStates: nextLayer.size,
      probabilitySum: sum,
    });
    layer = nextLayer;
  });

  const terminals: TerminalState[] = [...layer.values()]
    .map((n) => ({ state: n.state, probability: n.probability }))
    .sort((a, b) => {
      const key = (s: EngineState) => s.owned.join(',');
      return key(a.state) < key(b.state) ? -1 : key(a.state) > key(b.state) ? 1 : 0;
    });

  return { steps, terminals, groupOrder: table.groups };
}

function cloneState(s: EngineState): EngineState {
  return {
    owned: [...s.owned],
    counters: { ...s.counters },
    acquired: { ...s.acquired },
  };
}
