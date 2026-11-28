/** 回放：给定关卡与指令序列，从头重放并返回结果。 */

import { Engine, fingerprint, type GameEvent } from './engine.ts';
import type { LevelDef } from './level.ts';
import { formatTimeline } from './timeline.ts';
import type { Command } from './types.ts';

export interface ReplayResult {
  won: boolean;
  events: GameEvent[];
  timeline: string;
  fingerprint: string;
}

export function replay(level: LevelDef, commands: Command[]): ReplayResult {
  const engine = new Engine(level);
  for (const cmd of commands) engine.apply(cmd);
  return {
    won: engine.won,
    events: engine.events,
    timeline: formatTimeline(engine.events),
    fingerprint: fingerprint(engine),
  };
}

/**
 * 确定性校验：同一串指令重放两次，逐回合指纹与完整事件流都必须一致。
 * 返回 null 表示一致，否则返回首次出现分歧的描述。
 */
export function checkDeterminism(level: LevelDef, commands: Command[]): string | null {
  const run = () => {
    const engine = new Engine(level);
    const prints: string[] = [fingerprint(engine)];
    for (const cmd of commands) {
      engine.apply(cmd);
      prints.push(fingerprint(engine));
    }
    return { prints, events: JSON.stringify(engine.events) };
  };
  const a = run();
  const b = run();
  for (let i = 0; i < a.prints.length; i++) {
    if (a.prints[i] !== b.prints[i]) {
      return `第 ${i} 步后状态指纹不一致`;
    }
  }
  if (a.events !== b.events) return '事件流不一致';
  return null;
}
