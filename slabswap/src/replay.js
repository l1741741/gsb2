// 确定性回放：回放文件只包含关卡 id 与规范指令序列，不含任何动画时间或
// 渲染状态。用同一套引擎从初始局面严格复演，结果必须与当时一致；
// 任何一步非法都记录分歧位置并停止——回放不会走出另一局。

import { GameSession } from './session.js';
import { parseLevel, isWon } from './engine.js';

export const REPLAY_FORMAT = 'slabswap-replay';
export const REPLAY_VERSION = 1;

export class ReplayFormatError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ReplayFormatError';
  }
}

/** 从会话导出可离线保存/分享的回放对象（纯 JSON 数据）。 */
export function exportReplay(session) {
  return {
    format: REPLAY_FORMAT,
    version: REPLAY_VERSION,
    levelId: session.level.id,
    levelName: session.level.name,
    commands: structuredClone(session.commands),
    summary: {
      turns: session.state.turn,
      won: isWon(session.level, session.state),
      fingerprint: session.fingerprint(),
    },
  };
}

/** 校验并解析回放 JSON（接受对象或 JSON 字符串）。 */
export function parseReplay(input) {
  const data = typeof input === 'string' ? JSON.parse(input) : input;
  if (!data || typeof data !== 'object') throw new ReplayFormatError('回放内容不是 JSON 对象');
  if (data.format !== REPLAY_FORMAT) {
    throw new ReplayFormatError(`回放格式标识不匹配：${String(data.format)}`);
  }
  if (data.version !== REPLAY_VERSION) {
    throw new ReplayFormatError(`不支持的回放版本：${String(data.version)}`);
  }
  if (typeof data.levelId !== 'string' || data.levelId.length === 0) {
    throw new ReplayFormatError('回放缺少 levelId');
  }
  if (!Array.isArray(data.commands)) throw new ReplayFormatError('回放缺少 commands 数组');
  data.commands.forEach((command, index) => {
    if (!command || typeof command !== 'object' || typeof command.type !== 'string') {
      throw new ReplayFormatError(`第 ${index + 1} 条指令格式无效`);
    }
    if (command.type === 'move' && !['up', 'down', 'left', 'right'].includes(command.dir)) {
      throw new ReplayFormatError(`第 ${index + 1} 条移动指令方向无效`);
    }
    if (command.type !== 'move' && command.type !== 'swap') {
      throw new ReplayFormatError(`第 ${index + 1} 条指令类型未知：${command.type}`);
    }
  });
  return data;
}

/**
 * 在指定关卡上完整复演回放。
 * 返回 { ok, replay, session, steps, divergenceAt?, fingerprintMatches? }。
 */
export function runReplay(levelDef, replayInput) {
  const replay = parseReplay(replayInput);
  const level = parseLevel(levelDef);
  if (replay.levelId !== level.id) {
    throw new ReplayFormatError(`回放属于关卡 ${replay.levelId}，当前关卡是 ${level.id}`);
  }

  const session = new GameSession(level);
  const steps = [];
  for (let index = 0; index < replay.commands.length; index += 1) {
    const command = replay.commands[index];
    const outcome = session.apply(command);
    steps.push({
      index,
      command,
      ok: outcome.ok,
      reason: outcome.ok ? null : outcome.reason,
    });
    if (!outcome.ok) {
      return { ok: false, replay, session, steps, divergenceAt: index };
    }
  }

  const fingerprint = session.fingerprint();
  const expected = replay.summary?.fingerprint ?? null;
  return {
    ok: true,
    replay,
    session,
    steps,
    fingerprint,
    fingerprintMatches: expected === null ? null : fingerprint === expected,
  };
}

/** 回放文件的建议文件名。 */
export function replayFileName(replay, date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
    + `-${pad(date.getHours())}${pad(date.getMinutes())}`;
  return `slabswap-${replay.levelId}-${stamp}.json`;
}
