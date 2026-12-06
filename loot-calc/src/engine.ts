/**
 * 开箱规则引擎。
 *
 * 一次抽取（打开前按当前规则检查候选）：
 * 1. 排除已拥有的 firstOnly 装备与本箱不存在的奖励，得到每个奖励的当前候选资格。
 * 2. 找出本抽开始时计数 >= pity 的保底组；按组 priority 升序，选第一个在本箱仍有
 *    可用候选的组。没有任何组可触发则进入普通池。
 * 3. 保底池只含该组当前候选；普通池含本箱全部当前候选，外加箱型的 emptyWeight。
 * 4. 按整数权重等概率抽取；一次最多发出一项（或抽空）。
 * 5. 计数更新（基于本抽开始时的候选资格快照）：
 *    - 被发出的组：计数归零；
 *    - 其他在本抽开始时有可用候选的组：计数 +1；
 *    - 本抽开始时没有候选的组：计数保持不变；
 *    - 抽空不算任何组被发出，按上一条处理。
 */
import type { BoxDef, GroupDef, RewardDef } from './types.js';
import { Fraction } from './fraction.js';
import type { ValidatedTable } from './validate.js';

/** 引擎运行中的一个状态。 */
export interface EngineState {
  /** 已拥有的 firstOnly 装备奖励编号，有序，便于生成状态键。 */
  owned: number[];
  /** 每个保底组当前的连续未出计数。 */
  counters: Record<string, number>;
  /** 累计获得的消耗品/可重复奖励次数，按奖励编号记账（仅用于报告）。 */
  acquired: Record<number, number>;
}

/** 单条抽卡分支的发出内容。 */
export interface DrawOutcome {
  /** 奖励编号；抽空为 null。 */
  rewardId: number | null;
  rewardName: string;
  kind: 'equipment' | 'consumable' | 'empty';
  /** 本抽实际生效的保底组；普通池为 null。 */
  triggeredGroup: string | null;
  /** 调过候选后的有效权重（抽空为 emptyWeight）。 */
  effectiveWeight: number;
  /** 本抽候选池总权重。 */
  poolWeight: number;
  /** 参与本抽的候选（抽空项单独给出）。 */
  candidates: Array<{ reward: RewardDef; weight: number }>;
  emptyWeight: number;
}

/** 带精确概率的转移分支。 */
export interface Transition {
  outcome: DrawOutcome;
  probability: Fraction;
  next: EngineState;
}

/** 一次抽取的完整决策解释。 */
export interface DrawResolution {
  box: BoxDef;
  /** 保底触发前，每个组在本抽开始时是否有可用候选。 */
  groupEligibleAtStart: Record<string, boolean>;
  /** 本抽开始时达到保底阈值的组（按 priority 顺序）。 */
  pityArmed: GroupDef[];
  /** 实际生效的保底组；null 表示普通池。 */
  triggeredGroup: GroupDef | null;
  /** 保底达到阈值但因无候选而被跳过的组。 */
  skippedPityGroups: GroupDef[];
  transitions: Transition[];
}

export function initialState(
  table: ValidatedTable,
  initialEquipment: number[],
  initialCounters: Record<string, number>,
): EngineState {
  const counters: Record<string, number> = {};
  for (const g of table.groups) counters[g.id] = initialCounters[g.id] ?? 0;
  return {
    owned: [...initialEquipment].sort((a, b) => a - b),
    counters,
    acquired: {},
  };
}

function isCandidate(reward: RewardDef, state: EngineState): boolean {
  // 装备默认 firstOnly；已拥有则排除。
  if (reward.kind === 'equipment' && reward.firstOnly !== false) {
    return !state.owned.includes(reward.id);
  }
  return true;
}

/** 计算某状态下打开指定箱型的全部带概率转移。 */
export function resolveDraw(
  table: ValidatedTable,
  state: EngineState,
  box: BoxDef,
): DrawResolution {
  const groupEligibleAtStart: Record<string, boolean> = {};
  for (const g of table.groups) {
    groupEligibleAtStart[g.id] = box.rewards.some(
      (r) => r.group === g.id && isCandidate(r, state),
    );
  }

  const armed = table.groups.filter(
    (g) => (state.counters[g.id] ?? 0) >= g.pity,
  );
  const skipped: GroupDef[] = [];
  let triggered: GroupDef | null = null;
  for (const g of armed) {
    if (groupEligibleAtStart[g.id]) {
      triggered = g;
      break;
    }
    skipped.push(g);
  }

  const eligibleRewards = box.rewards.filter((r) => isCandidate(r, state));
  const poolRewards =
    triggered === null
      ? eligibleRewards
      : eligibleRewards.filter((r) => r.group === triggered.id);
  const emptyWeight = triggered === null ? box.emptyWeight ?? 0 : 0;
  const poolWeight =
    poolRewards.reduce((s, r) => s + r.weight, 0) + emptyWeight;

  if (poolWeight <= 0) {
    // 正常情况下校验层已保证不会发生（全抽空箱也显式给 emptyWeight）。
    throw new Error(
      `箱型 "${box.id}" 在当前状态下没有任何可抽权重（候选被全部排除且无 emptyWeight）`,
    );
  }

  const transitions: Transition[] = [];
  for (const reward of poolRewards) {
    const next = nextState(state, reward, triggered?.id ?? null, groupEligibleAtStart);
    transitions.push({
      outcome: {
        rewardId: reward.id,
        rewardName: reward.name,
        kind: reward.kind,
        triggeredGroup: triggered?.id ?? null,
        effectiveWeight: reward.weight,
        poolWeight,
        candidates: poolRewards.map((r) => ({ reward: r, weight: r.weight })),
        emptyWeight,
      },
      probability: new Fraction(BigInt(reward.weight), BigInt(poolWeight)),
      next,
    });
  }
  if (emptyWeight > 0) {
    const next = nextState(state, null, null, groupEligibleAtStart);
    transitions.push({
      outcome: {
        rewardId: null,
        rewardName: '（抽空）',
        kind: 'empty',
        triggeredGroup: null,
        effectiveWeight: emptyWeight,
        poolWeight,
        candidates: poolRewards.map((r) => ({ reward: r, weight: r.weight })),
        emptyWeight,
      },
      probability: new Fraction(BigInt(emptyWeight), BigInt(poolWeight)),
      next,
    });
  }

  return {
    box,
    groupEligibleAtStart,
    pityArmed: armed,
    triggeredGroup: triggered,
    skippedPityGroups: skipped,
    transitions,
  };
}

function nextState(
  state: EngineState,
  reward: RewardDef | null,
  emittedGroup: string | null,
  groupEligibleAtStart: Record<string, boolean>,
): EngineState {
  const counters: Record<string, number> = {};
  for (const [gid, c] of Object.entries(state.counters)) {
    if (gid === emittedGroup) {
      counters[gid] = 0;
    } else if (groupEligibleAtStart[gid]) {
      counters[gid] = c + 1;
    } else {
      counters[gid] = c;
    }
  }

  let owned = state.owned;
  const acquired = { ...state.acquired };
  if (reward !== null) {
    acquired[reward.id] = (acquired[reward.id] ?? 0) + 1;
    if (reward.kind === 'equipment' && reward.firstOnly !== false) {
      owned = [...state.owned, reward.id].sort((a, b) => a - b);
    }
  }
  return { owned, counters, acquired };
}

/** 稳定的状态合并键。 */
export function stateKey(s: EngineState): string {
  const owned = s.owned.join(',');
  const counters = Object.entries(s.counters)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([g, c]) => `${g}=${c}`)
    .join(';');
  const acquired = Object.entries(s.acquired)
    .sort(([a], [b]) => Number(a) - Number(b))
    .map(([id, n]) => `${id}:${n}`)
    .join(',');
  return `o[${owned}]|c[${counters}]|a[${acquired}]`;
}
