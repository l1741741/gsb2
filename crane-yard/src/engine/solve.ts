/**
 * 确定性 BFS 求解器（仅用于测试/关卡校验与可选的“提示”）。
 * 不使用任何随机数或时间；同一关卡与选项必得同一最短动作序列。
 *
 * 用途：
 * - 验证内置关卡确实可解，且最短解中包含规定机制（handover / syncMove）；
 * - 通过排除某类动作证明“不交接不可解 / 不同步不可解”。
 */
import type { Action, ActionKind, GameState, LevelDef } from './types.ts';
import { checkWin, createInitialState, enumerateActionCandidates, applyAction } from './rules.ts';
import { stateKey } from './geometry.ts';

export interface SolveOptions {
  /** 排除的动作种类（用于机制必要性证明）。 */
  excludeKinds?: ReadonlySet<ActionKind>;
  /** 探索状态上限，防止异常关卡无限膨胀。 */
  maxStates?: number;
  /** 最大搜索深度。 */
  maxDepth?: number;
}

export interface SolveResult {
  solution: Action[] | null;
  explored: number;
  /** 因达到状态/深度上限而提前停止（此时 null 不代表无解）。 */
  truncated: boolean;
}

interface SearchNode {
  parent: string | null;
  action: Action | null;
  depth: number;
}

export function solveLevel(level: LevelDef, start?: GameState, options: SolveOptions = {}): SolveResult {
  const maxStates = options.maxStates ?? 300_000;
  const maxDepth = options.maxDepth ?? 40;
  const excluded = options.excludeKinds ?? new Set<ActionKind>();

  const startState = start ?? createInitialState(level);
  const startKey = stateKey(startState);
  const nodes = new Map<string, SearchNode>();
  const states = new Map<string, GameState>();
  const queue: string[] = [startKey];
  nodes.set(startKey, { parent: null, action: null, depth: 0 });
  states.set(startKey, startState);

  let head = 0;
  let truncated = false;
  while (head < queue.length) {
    const key = queue[head]!;
    head += 1;
    const node = nodes.get(key)!;
    const state = states.get(key)!;

    if (checkWin(level, state)) {
      const actions: Action[] = [];
      let cur: string | null = key;
      while (cur) {
        const n: SearchNode = nodes.get(cur)!;
        if (n.action) actions.push(n.action);
        cur = n.parent;
      }
      actions.reverse();
      return { solution: actions, explored: nodes.size, truncated: false };
    }
    if (node.depth >= maxDepth) continue;

    for (const action of enumerateActionCandidates(level, state)) {
      if (excluded.has(action.kind)) continue;
      const result = applyAction(level, state, action);
      if (!result.ok || !result.state) continue;
      const nextKey = stateKey(result.state);
      if (nodes.has(nextKey)) continue;
      if (nodes.size >= maxStates) {
        truncated = true;
        break;
      }
      nodes.set(nextKey, { parent: key, action, depth: node.depth + 1 });
      states.set(nextKey, result.state);
      queue.push(nextKey);
    }
    if (truncated) break;
  }
  return { solution: null, explored: nodes.size, truncated };
}

/** 统计动作序列中某类动作的出现次数。 */
export function countKind(actions: readonly Action[], kind: ActionKind): number {
  return actions.reduce((n, a) => (a.kind === kind ? n + 1 : n), 0);
}
