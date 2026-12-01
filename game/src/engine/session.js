// 游戏会话：持有当前状态、撤销快照栈与已提交指令序列。
// 撤销 = 恢复上一个成功指令之前的完整快照，并从回放指令序列中移除该指令。
// 非法指令不入栈、不入序列、不推进回合。

import { applyCommand, createGame, validateCommand } from './engine.js';
import { exportReplay } from './replay.js';

export class GameSession {
  constructor(level) {
    this.level = level;
    this.state = createGame(level);
    /** @type {object[]} 每个元素是某次成功指令执行前的状态快照 */
    this.history = [];
    /** @type {object[]} 与当前状态对应的、按顺序提交的指令（即回放脚本） */
    this.commands = [];
  }

  // 执行一条指令。成功时返回 { ok:true, report }；失败时返回 { ok:false, error }，
  // 且会话状态完全不变。
  apply(cmd) {
    const check = validateCommand(this.state, this.level, cmd);
    if (!check.ok) return { ok: false, error: check };

    this.history.push(structuredClone(this.state));
    this.commands.push(cmd);
    const result = applyCommand(this.state, this.level, cmd);
    if (!result.ok) {
      // 理论上不会发生（刚校验过）；兜底回滚快照。
      this.state = this.history.pop();
      this.commands.pop();
      return result;
    }
    return { ok: true, report: result.report };
  }

  undo() {
    if (this.history.length === 0) return false;
    this.state = this.history.pop();
    this.commands.pop();
    return true;
  }

  canUndo() {
    return this.history.length > 0;
  }

  reset() {
    this.state = createGame(this.level);
    this.history = [];
    this.commands = [];
  }

  toReplay() {
    return exportReplay(this);
  }
}
