/**
 * GameSession：在纯引擎之上管理“当前状态 + 动作日志 + 撤销栈”。
 * 界面只与 Session 交互；Session 不碰 DOM、不碰动画。
 */
import type { Action, ActionResult, GameState, LevelDef } from './types.ts';
import { applyAction, createInitialState } from './rules.ts';

export class GameSession {
  readonly level: LevelDef;
  state: GameState;
  /** 已成功提交的动作日志（确定性回放的输入）。 */
  readonly log: Action[] = [];
  /** 每次成功动作之前的状态快照，用于撤销。 */
  private readonly past: GameState[] = [];
  /** 最近一次指令试算/执行结果（UI 用来展示冲突原因）。 */
  lastResult: ActionResult | null = null;

  constructor(level: LevelDef) {
    this.level = level;
    this.state = createInitialState(level);
  }

  /** 执行一条指令；失败时状态、步数、日志、撤销栈均不变。 */
  dispatch(action: Action): ActionResult {
    const result = applyAction(this.level, this.state, action);
    this.lastResult = result;
    if (result.ok && result.state) {
      this.past.push(this.state);
      this.state = result.state;
      this.log.push(action);
    }
    return result;
  }

  /** 撤销最近一次成功动作；返回是否真的撤销了一步。 */
  undo(): boolean {
    const previous = this.past.pop();
    if (!previous) return false;
    this.state = previous;
    this.log.pop();
    this.lastResult = null;
    return true;
  }

  get canUndo(): boolean {
    return this.past.length > 0;
  }

  get undoDepth(): number {
    return this.past.length;
  }

  reset(): void {
    this.state = createInitialState(this.level);
    this.log.length = 0;
    this.past.length = 0;
    this.lastResult = null;
  }
}
