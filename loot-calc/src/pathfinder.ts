/**
 * 在给定箱型序列中，搜索一条能获得指定奖励的可行路径。
 * 只沿规则引擎真实可达的转移搜索（概率 > 0 的分支），找到第一条即返回。
 * 路径逐步记录：生效保底组、调过候选后的权重池、本抽分支概率与计数变化。
 */
import { resolveDraw, type EngineState } from './engine.js';
import { Fraction } from './fraction.js';
import type { ValidatedTable } from './validate.js';
import type { RewardDef } from './types.js';

export interface PathStep {
  index: number;
  boxId: string;
  triggeredGroup: string | null;
  armedGroups: string[];
  skippedPityGroups: string[];
  /** 调过候选后的本抽权重池。 */
  pool: Array<{ rewardId: number; name: string; weight: number; group: string | null }>;
  emptyWeight: number;
  poolWeight: number;
  /** 本抽选中项。 */
  chosenRewardId: number | null;
  chosenName: string;
  /** 条件概率：在走到本抽的前提下，选中该项的权重分数。 */
  branchProbability: Fraction;
  countersBefore: Record<string, number>;
  countersAfter: Record<string, number>;
  ownedBefore: number[];
  ownedAfter: number[];
}

export interface FoundPath {
  targetRewardId: number;
  targetName: string;
  /** 目标在第几抽首次获得（从 1 开始）。 */
  obtainedAt: number;
  steps: PathStep[];
  /** 路径联合概率（各条件分支之积），精确分数。 */
  jointProbability: Fraction;
}

export class PathNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PathNotFoundError';
  }
}

export function findPath(
  table: ValidatedTable,
  start: EngineState,
  boxes: string[],
  targetRewardId: number,
): FoundPath {
  const target = locateReward(table, targetRewardId);
  const path: PathStep[] = [];

  const dfs = (state: EngineState, depth: number, joint: Fraction): FoundPath | null => {
    if (depth >= boxes.length) return null;
    const boxId = boxes[depth];
    if (boxId === undefined) return null;
    const box = table.boxIndex.get(boxId);
    if (!box) throw new Error(`内部错误：箱型 ${boxId} 未通过校验`);
    const resolution = resolveDraw(table, state, box);

    // 优先探索直接命中目标的分支，缩短路径。
    const ordered = [...resolution.transitions].sort((a, b) => {
      const score = (id: number | null) => (id === targetRewardId ? 0 : 1);
      return score(a.outcome.rewardId) - score(b.outcome.rewardId);
    });

    for (const tr of ordered) {
      const step: PathStep = {
        index: depth + 1,
        boxId,
        triggeredGroup: tr.outcome.triggeredGroup,
        armedGroups: resolution.pityArmed.map((g) => g.id),
        skippedPityGroups: resolution.skippedPityGroups.map((g) => g.id),
        pool: tr.outcome.candidates.map((c) => ({
          rewardId: c.reward.id,
          name: c.reward.name,
          weight: c.weight,
          group: c.reward.group ?? null,
        })),
        emptyWeight: tr.outcome.emptyWeight,
        poolWeight: tr.outcome.poolWeight,
        chosenRewardId: tr.outcome.rewardId,
        chosenName: tr.outcome.rewardName,
        branchProbability: tr.probability,
        countersBefore: { ...state.counters },
        countersAfter: { ...tr.next.counters },
        ownedBefore: [...state.owned],
        ownedAfter: [...tr.next.owned],
      };
      path.push(step);
      const nextJoint = joint.mul(tr.probability);
      if (tr.outcome.rewardId === targetRewardId) {
        return {
          targetRewardId,
          targetName: target.name,
          obtainedAt: depth + 1,
          steps: [...path],
          jointProbability: nextJoint,
        };
      }
      const deeper = dfs(tr.next, depth + 1, nextJoint);
      if (deeper) return deeper;
      path.pop();
    }
    return null;
  };

  const result = dfs(start, 0, Fraction.ONE);
  if (!result) {
    throw new PathNotFoundError(
      `在给定的 ${boxes.length} 抽序列中，奖励 #${targetRewardId}（${target.name}）没有任何可达路径：` +
        '可能被初始背包排除，或其所在保底组在序列内始终拿不到候选。',
    );
  }
  return result;
}

function locateReward(table: ValidatedTable, id: number): RewardDef {
  for (const box of table.boxes) {
    const r = box.rewards.find((x) => x.id === id);
    if (r) return r;
  }
  throw new PathNotFoundError(`奖励 #${id} 在任何箱型中都不存在`);
}
