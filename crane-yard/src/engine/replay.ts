/**
 * 确定性回放：给定关卡与动作日志，从初始状态逐条重放，产出每一帧状态。
 * 因为引擎是纯离散状态机（无时钟/随机/动画依赖），同一日志永远得到同一组帧。
 */
import type { Action, ActionResult, GameState, LevelDef, ReplayLog } from './types.ts';
import { applyAction, createInitialState } from './rules.ts';

export interface ReplayFrame {
  /** 0 = 初始状态；i = 执行第 i 条动作之后。 */
  index: number;
  action: Action | null;
  result: ActionResult;
  state: GameState;
}

export interface ReplayRun {
  ok: boolean;
  frames: ReplayFrame[];
  finalState: GameState;
  /** 第一条失败动作的位置与结果（合法日志不应出现）。 */
  failure?: { index: number; action: Action; result: ActionResult };
}

export function runReplay(level: LevelDef, actions: readonly Action[]): ReplayRun {
  let state = createInitialState(level);
  const frames: ReplayFrame[] = [{ index: 0, action: null, result: { ok: true, state }, state }];
  for (let i = 0; i < actions.length; i += 1) {
    const action = actions[i]!;
    const result = applyAction(level, state, action);
    if (!result.ok || !result.state) {
      return { frames, ok: false, finalState: state, failure: { index: i, action, result } };
    }
    state = result.state;
    frames.push({ index: i + 1, action, result, state });
  }
  return { ok: true, frames, finalState: state };
}

export function serializeReplay(log: ReplayLog): string {
  return JSON.stringify(log, null, 2);
}

/** 解析并做最小结构校验；非法输入抛出带中文信息的错误。 */
export function parseReplayText(text: string): ReplayLog {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('回放文件不是合法 JSON。');
  }
  if (typeof raw !== 'object' || raw === null) throw new Error('回放内容必须是对象。');
  const obj = raw as Record<string, unknown>;
  if (typeof obj.levelId !== 'string' || !Array.isArray(obj.actions)) {
    throw new Error('回放缺少 levelId 或 actions 数组。');
  }
  const actions = obj.actions as unknown[];
  for (const [i, a] of actions.entries()) {
    if (typeof a !== 'object' || a === null || typeof (a as { kind?: unknown }).kind !== 'string') {
      throw new Error(`第 ${i + 1} 条动作格式非法。`);
    }
  }
  return {
    levelId: obj.levelId,
    actions: actions as Action[],
    name: typeof obj.name === 'string' ? obj.name : undefined,
  };
}

/** 把一次会话的日志包装成可导出的回放记录。 */
export function logFromSession(level: LevelDef, actions: readonly Action[], name?: string): ReplayLog {
  return { levelId: level.id, actions: [...actions], name };
}
