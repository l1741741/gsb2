// 回放格式：关卡 id + 确定性指令序列。
// 导出的 JSON 可离线保存、分享；导入后用同一引擎逐条重放，
// 应当得到与导出时一致的状态（关卡定义版本固定时）。

import { GameSession } from './session.js';

export const REPLAY_FORMAT = 'temp-power-drill-replay';
export const REPLAY_VERSION = 1;

export class ReplayFormatError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ReplayFormatError';
  }
}

// session: GameSession 或 { level, commands, state }
export function exportReplay(session) {
  const state = session.state;
  return {
    format: REPLAY_FORMAT,
    version: REPLAY_VERSION,
    levelId: session.level.id,
    levelName: session.level.name,
    commands: structuredClone(session.commands),
    summary: {
      status: state.status,
      turns: state.turn,
      energyLeft: state.battery.energy,
      batteryCapacity: state.battery.capacity,
    },
  };
}

export function parseReplay(input) {
  const data = typeof input === 'string' ? JSON.parse(input) : input;
  if (!data || typeof data !== 'object') {
    throw new ReplayFormatError('回放内容不是 JSON 对象');
  }
  if (data.format !== REPLAY_FORMAT) {
    throw new ReplayFormatError(`回放格式标识不匹配：${String(data.format)}`);
  }
  if (data.version !== REPLAY_VERSION) {
    throw new ReplayFormatError(`不支持的回放版本：${String(data.version)}`);
  }
  if (!data.levelId || typeof data.levelId !== 'string') {
    throw new ReplayFormatError('回放缺少 levelId');
  }
  if (!Array.isArray(data.commands)) {
    throw new ReplayFormatError('回放缺少 commands 数组');
  }
  for (const [index, cmd] of data.commands.entries()) {
    if (!cmd || typeof cmd !== 'object' || typeof cmd.t !== 'string') {
      throw new ReplayFormatError(`第 ${index + 1} 条指令格式无效`);
    }
  }
  return data;
}

// 在给定关卡上重放回放。返回逐条结果与最终会话；
// 任何一条指令非法都会记录在 results 中并停止（正常导出的回放不应出现）。
export function runReplay(level, replayInput) {
  const replay = parseReplay(replayInput);
  if (replay.levelId !== level.id) {
    throw new ReplayFormatError(
      `回放属于关卡 ${replay.levelId}，当前关卡是 ${level.id}`,
    );
  }
  const session = new GameSession(level);
  const results = [];
  for (const [index, cmd] of replay.commands.entries()) {
    const outcome = session.apply(cmd);
    results.push({
      index,
      command: cmd,
      ok: outcome.ok,
      error: outcome.ok ? null : outcome.error,
      status: outcome.ok ? outcome.report.status : session.state.status,
      turn: session.state.turn,
    });
    if (!outcome.ok) break;
  }
  return { replay, session, results, ok: results.every((r) => r.ok) };
}

// 生成可下载的回放文件名。
export function replayFileName(replay, date = new Date()) {
  const stamp = `${date.getFullYear()}${String(date.getMonth() + 1).padStart(2, '0')}`
    + `${String(date.getDate()).padStart(2, '0')}-${String(date.getHours()).padStart(2, '0')}`
    + `${String(date.getMinutes()).padStart(2, '0')}`;
  return `replay-${replay.levelId}-${stamp}.json`;
}
