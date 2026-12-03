/**
 * 时间扩展的分层动态规划搜索。
 *
 * 设计要点：
 * - 状态按 tick 分层（第 k 层 = t = k*dt），每条边恰好推进一个固定步；
 * - 状态身份默认是精确定点键；可通过 search.cellPx 启用位置栅格去重
 *   （物理与回放仍是 1/1000px 精确定点，栅格只影响搜索备忘录）；
 * - 同一时空键保留“路线质量代价”最小的前驱：基础代价每步 1，
 *   跳跃额外加 JUMP_COST、向左回头加 LEFT_COST、向右推进有微小奖励，
 *   使命中出口的路线优先选择“步行/随动 + 必要跳跃”的可读路线；
 * - 整层全部展开（除预算外不剪枝），因此：
 *   · 命中出口 → found，父链动作序列交给 replay 独立复验；
 *   · 层自然穷尽 / 走到时限 → impossible（在声明的搜索模型内可确证）；
 *   · 节点预算耗尽 → search-limited（不能下结论）；
 * - 所有真实发生的挡板被挡转移与访问状态都采集给诊断。
 */

import { ALL_ACTIONS, FIXED_SCALE } from './types.js';
import type {
  Action,
  LimitInfo,
  ProofInfo,
  ResolvedLevel,
  SimState,
  Verdict,
} from './types.js';
import { boxOverlapsExit, initialState, stateKey, transition } from './physics.js';

const MAX_BLOCKED_RECORDS = 4000;
/** 路线质量代价权重（只在“都能到出口”的路线间做选择，不影响物理可行性） */
const JUMP_COST = 4;
const LEFT_COST = 1.5;
const RIGHT_BONUS = 0.05;

interface DNode {
  state: SimState;
  parent: DNode | null;
  action: Action | null;
  cost: number;
  key: string;
}

export interface BlockedRecord {
  barrierId: string;
  tick: number;
  action: Action;
  /** Q 单位的角色左上角线段 */
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface SearchOutcome {
  verdict: Verdict;
  actions: Action[] | null;
  exitTick: number | null;
  stats: {
    exploredNodes: number;
    expandedNodes: number;
    transitions: number;
    ticksExplored: number;
  };
  stopKind: 'found' | 'exhausted' | 'deadline' | 'max-nodes';
  blockedRecords: BlockedRecord[];
  blockedCountByBarrier: Record<string, number>;
  blockedFirstLast: Record<string, { firstTick: number; lastTick: number }>;
  blockedByStateKey: Record<string, number>;
  visitedStates: SimState[];
  proof: ProofInfo | null;
  limit: LimitInfo | null;
  cellPx: number;
}

export function searchLevel(input: ResolvedLevel): SearchOutcome {
  const maxTicks = input.search.maxTicks;
  const maxNodes = input.search.maxNodes;
  const cellPx = input.search.cellPx;
  const cellQ = Math.round(cellPx * FIXED_SCALE);

  const keyOf = (s: SimState): string => {
    if (cellQ <= 1) return stateKey(s);
    const qx = Math.round(s.x / cellQ);
    const qy = Math.round(s.y / cellQ);
    return `${s.tick}|${qx}|${qy}|${s.vy}|${s.grounded ? 1 : 0}|${s.support ?? '-'}`;
  };

  const rootState = initialState(input);
  const root: DNode = { state: rootState, parent: null, action: null, cost: 0, key: keyOf(rootState) };

  let current: DNode[] = [root];
  let createdNodes = 1;
  let expandedNodes = 0;
  let transitions = 0;
  let ticksExplored = 0;

  const blockedRecords: BlockedRecord[] = [];
  const blockedCountByBarrier: Record<string, number> = {};
  const blockedFirstLast: Record<string, { firstTick: number; lastTick: number }> = {};
  const blockedByStateKey: Record<string, number> = {};
  const visitedStates: SimState[] = [rootState];

  let budgetStop = false;
  let bestExit: DNode | null = boxOverlapsExit(rootState, input) ? root : null;

  const recordBlocked = (
    state: SimState,
    action: Action,
    barrierId: string,
    seg: { x0: number; y0: number; x1: number; y1: number },
  ): void => {
    const key = stateKey(state);
    blockedByStateKey[key] = (blockedByStateKey[key] ?? 0) + 1;
    blockedCountByBarrier[barrierId] = (blockedCountByBarrier[barrierId] ?? 0) + 1;
    const fl = blockedFirstLast[barrierId];
    if (!fl) blockedFirstLast[barrierId] = { firstTick: state.tick, lastTick: state.tick };
    else {
      fl.firstTick = Math.min(fl.firstTick, state.tick);
      fl.lastTick = Math.max(fl.lastTick, state.tick);
    }
    if (blockedRecords.length < MAX_BLOCKED_RECORDS) {
      blockedRecords.push({
        barrierId,
        tick: state.tick,
        action: { ...action },
        x0: seg.x0,
        y0: seg.y0,
        x1: seg.x1,
        y1: seg.y1,
      });
    }
  };

  for (let k = 0; k < maxTicks && !budgetStop; k++) {
    ticksExplored = k + 1;
    // 确定性展开顺序：最靠右的状态先扩张（影响被挡采样的代表性与父链 tie-break）
    current.sort((a, b) => b.state.x - a.state.x || a.state.y - b.state.y);

    const nextMap = new Map<string, DNode>();

    for (const node of current) {
      expandedNodes++;
      const s = node.state;
      for (const action of ALL_ACTIONS) {
        transitions++;
        const result = transition(input, s, action);
        if (!result.ok) {
          recordBlocked(s, action, result.barrierId, result.segment);
          continue;
        }
        const ns = result.state;
        const key = keyOf(ns);
        const stepCost =
          1 +
          (action.jump === 1 ? JUMP_COST : 0) +
          (action.dir === -1 ? LEFT_COST : 0) -
          (action.dir === 1 ? RIGHT_BONUS : 0);
        const cost = node.cost + stepCost;

        const existing = nextMap.get(key);
        if (existing !== undefined && existing.cost <= cost) continue;

        if (existing === undefined && createdNodes >= maxNodes) {
          budgetStop = true;
          break;
        }
        if (existing === undefined) createdNodes++;

        const child: DNode = { state: ns, parent: node, action, cost, key };
        nextMap.set(key, child);
        visitedStates.push(ns);

        if (boxOverlapsExit(ns, input) && (bestExit === null || cost < bestExit.cost)) {
          bestExit = child;
        }
      }
      if (budgetStop) break;
    }

    if (budgetStop) break;
    if (nextMap.size === 0) {
      current = [];
      break;
    }
    current = [...nextMap.values()];

    // 代价最优路线的提前停止：每条边代价 >= MIN_EDGE_COST，
    // 若未来任何更深层出口路线的代价下界都不小于当前最优出口代价，
    // 则继续搜索不可能选出更优路线。
    if (bestExit !== null) {
      const minEdgeCost = 1 - RIGHT_BONUS;
      const futureTickLowerBound = k + 2; // 下一层之后才可能出现的出口 tick
      if (minEdgeCost * futureTickLowerBound >= bestExit.cost) break;
    }
  }

  const baseStats = { exploredNodes: createdNodes, expandedNodes, transitions, ticksExplored };
  const diag = { blockedRecords, blockedCountByBarrier, blockedFirstLast, blockedByStateKey, visitedStates, cellPx };

  if (bestExit !== null) {
    return {
      verdict: 'found',
      actions: reconstructActions(bestExit),
      exitTick: bestExit.state.tick,
      stats: baseStats,
      stopKind: 'found',
      ...diag,
      proof: null,
      limit: null,
    };
  }

  if (budgetStop) {
    const limit: LimitInfo = {
      kind: 'max-nodes',
      value: maxNodes,
      exploredNodes: createdNodes,
      ticksExplored,
    };
    return {
      verdict: 'search-limited',
      actions: null,
      exitTick: null,
      stats: baseStats,
      stopKind: 'max-nodes',
      ...diag,
      proof: null,
      limit,
    };
  }

  // 预算未耗尽：某层无后继（空间穷尽）或走满时限层
  const exhausted = current.length === 0 || ticksExplored < maxTicks;
  const proof: ProofInfo = {
    kind: exhausted ? 'exhausted' : 'deadline',
    exploredNodes: createdNodes,
    expandedNodes,
    transitions,
    ticksExplored,
    reachableStates: createdNodes,
    cellPx,
  };
  return {
    verdict: 'impossible',
    actions: null,
    exitTick: null,
    stats: baseStats,
    stopKind: exhausted ? 'exhausted' : 'deadline',
    ...diag,
    proof,
    limit: null,
  };
}

function reconstructActions(node: DNode): Action[] {
  const actions: Action[] = [];
  let cur: DNode | null = node;
  while (cur && cur.action) {
    actions.push(cur.action);
    cur = cur.parent;
  }
  actions.reverse();
  return actions;
}

/** Q 距离（到出口矩形的最近距离，像素） */
export function distanceToExitPx(s: SimState, input: ResolvedLevel): number {
  const b = { x: s.x, y: s.y, w: input.character.w, h: input.character.h };
  const e = input.exit;
  const dx = Math.max(e.x - (b.x + b.w), b.x - (e.x + e.w), 0);
  const dy = Math.max(e.y - (b.y + b.h), b.y - (e.y + e.h), 0);
  return Math.hypot(dx, dy) / FIXED_SCALE;
}
