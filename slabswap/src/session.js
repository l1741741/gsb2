// 会话层：持有当前状态、成功动作前的完整快照栈与已提交指令序列。
// 撤销 = 恢复上一个成功指令之前的完整快照，并从指令日志末尾移除该指令；
// 因此撤销后再走的新指令会替换被放弃的分支，回放日志永远对应当前这条时间线。
// 非法指令不产生快照、不入日志、不推进回合。

import {
  parseLevel,
  createInitialState,
  cloneState,
  normalizeCommand,
  planAction,
  stateFingerprint,
} from './engine.js';

export class GameSession {
  /**
   * @param {object} levelDef 关卡定义或已编译关卡
   * @param {{ commands?: object[] }} [options] 可选：从指令日志恢复（用于回放/
   *   本地存档/导入回放）；恢复过程同样建立快照栈，恢复后仍可逐步撤销。
   */
  constructor(levelDef, options = {}) {
    this.level = parseLevel(levelDef);
    this.state = createInitialState(this.level);
    /** @type {{ state: object, command: object }[]} */
    this.history = [];
    /** @type {object[]} 规范指令序列，即回放脚本 */
    this.commands = [];

    if (Array.isArray(options.commands)) {
      for (const command of options.commands) {
        const outcome = this.apply(command);
        if (!outcome.ok) {
          throw new Error(
            `恢复指令日志在第 ${this.commands.length} 条失败：${outcome.reason}`,
          );
        }
      }
    }
  }

  /** 执行一条指令；成功返回 { ok:true }，失败返回引擎的失败结果且会话不变。 */
  apply(action) {
    let command;
    try {
      command = normalizeCommand(action);
    } catch (error) {
      return { ok: false, reason: 'bad-command', message: error.message };
    }
    const result = planAction(this.level, this.state, command);
    if (!result.ok) return result;

    this.history.push({ state: cloneState(this.state), command });
    this.commands.push(command);
    this.state = result.state;
    return { ok: true, result };
  }

  /** 撤销最近一次成功动作；没有可撤销内容时返回 false。 */
  undo() {
    const entry = this.history.pop();
    if (!entry) return false;
    this.state = entry.state;
    this.commands.pop();
    return true;
  }

  canUndo() {
    return this.history.length > 0;
  }

  /** 回到本关初始局面并清空历史与日志。 */
  reset() {
    this.state = createInitialState(this.level);
    this.history = [];
    this.commands = [];
  }

  fingerprint() {
    return stateFingerprint(this.state);
  }
}
