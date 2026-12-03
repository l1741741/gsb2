/**
 * input.ts —— 输入文件的格式定义与校验。
 *
 * 输入文件是一份 JSON 场景，同时记录“按键原本发生在哪一步”（targetStep）
 * 以及“什么时候送达”（arriveStep）。同一份有效输入可以配不同的到达表，
 * 用来验证最终状态与到达顺序无关。
 */
import type { PlayerInput, PlayerId } from './core.ts';

export interface InputEvent {
  /** 该按键在逻辑上属于哪一步（玩家真实操作时刻）。 */
  targetStep: number;
  /** 该按键在第几步才被主机收到（≥ targetStep；相等表示准时）。 */
  arriveStep: number;
  player: PlayerId;
  input: PlayerInput;
  /** 可选标签，便于在日志与画面里定位某条按键。 */
  label?: string;
}

export interface Scenario {
  name: string;
  /** 模拟总步数。 */
  totalSteps: number;
  /** 回滚保存窗口：最多保留多少个历史快照。 */
  rollbackWindow: number;
  events: InputEvent[];
}

export type RejectReason = 'duplicate' | 'conflict' | 'tooLate' | 'outOfRange';

export interface RejectedEvent {
  reason: RejectReason;
  event: InputEvent;
  /** 冲突时已登记的那条输入；其余原因为 null。 */
  existing: PlayerInput | null;
  /** 发生时主机所在步（tooLate 时给出最老可修正步）。 */
  atStep: number;
}

export function parsePlayerInput(raw: unknown): PlayerInput {
  if (typeof raw !== 'object' || raw === null) throw new Error('input 必须是对象');
  const r = raw as Record<string, unknown>;
  const action = r.action;
  const dir = r.dir ?? 'none';
  const actions = ['none', 'move', 'charge', 'dodge'];
  const dirs = ['left', 'right', 'up', 'down', 'none'];
  if (typeof action !== 'string' || !actions.includes(action)) {
    throw new Error(`非法 action: ${String(action)}`);
  }
  if (typeof dir !== 'string' || !dirs.includes(dir)) {
    throw new Error(`非法 dir: ${String(dir)}`);
  }
  return { action: action as PlayerInput['action'], dir: dir as PlayerInput['dir'] };
}

export function loadScenario(raw: unknown): Scenario {
  if (typeof raw !== 'object' || raw === null) throw new Error('场景必须是 JSON 对象');
  const r = raw as Record<string, unknown>;
  const name = typeof r.name === 'string' ? r.name : 'unnamed';
  const totalSteps = Number(r.totalSteps);
  const rollbackWindow = Number(r.rollbackWindow);
  if (!Number.isInteger(totalSteps) || totalSteps <= 0) throw new Error('totalSteps 必须是正整数');
  if (!Number.isInteger(rollbackWindow) || rollbackWindow <= 0) {
    throw new Error('rollbackWindow 必须是正整数');
  }
  if (!Array.isArray(r.events)) throw new Error('events 必须是数组');
  const events: InputEvent[] = r.events.map((item, idx) => {
    if (typeof item !== 'object' || item === null) throw new Error(`events[${idx}] 必须是对象`);
    const e = item as Record<string, unknown>;
    const targetStep = Number(e.targetStep);
    const arriveStep = Number(e.arriveStep);
    const player = Number(e.player);
    if (!Number.isInteger(targetStep) || targetStep < 1) {
      throw new Error(`events[${idx}].targetStep 必须是 ≥1 的整数`);
    }
    if (!Number.isInteger(arriveStep) || arriveStep < targetStep) {
      throw new Error(`events[${idx}].arriveStep 必须是 ≥ targetStep 的整数`);
    }
    if (player !== 0 && player !== 1) throw new Error(`events[${idx}].player 必须是 0 或 1`);
    return {
      targetStep,
      arriveStep,
      player: player as PlayerId,
      input: parsePlayerInput(e.input),
      label: typeof e.label === 'string' ? e.label : undefined,
    };
  });
  return { name, totalSteps, rollbackWindow, events };
}
