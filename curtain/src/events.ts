import type { Vec2 } from './types.ts';

/**
 * 回放输入事件：播放时间线上可重现的人为操作。
 * 同一时刻的事件按数组顺序处理。
 */

/** 把挂架移动到世界坐标（相对挂架自身关键帧的覆盖输入）。 */
export interface MoveHangerEvent {
  type: 'moveHanger';
  /** 生效时刻（秒）。 */
  time: number;
  hangerId: string;
  pos: Vec2;
}

/** 松开某个挂点；重复松开同一挂点是空操作。 */
export interface ReleasePinEvent {
  type: 'releasePin';
  time: number;
  nodeId: number;
}

export type InputEvent = MoveHangerEvent | ReleasePinEvent;

/** 求解器在推进中产生的断裂记录。每条连接至多一条。 */
export interface BreakEvent {
  type: 'break';
  /** 断裂被确认的时刻（秒），即过载持续时间首次达到阈值的那个固定步。 */
  time: number;
  /** 步序号，便于测试精确比对。 */
  step: number;
  linkId: string;
  /** 断裂瞬间的拉伸比（当前长度 / 静止长度）。 */
  stretch: number;
}

export type ReplayEvent = InputEvent | BreakEvent;

/**
 * 无法稳定求解时抛出的结构化错误。
 * 调用方应展示该错误并停在出错时刻，而不是继续绘制发散的结点。
 */
export class StabilityError extends Error {
  readonly time: number;
  readonly step: number;
  /** 相关障碍 id；无明确障碍（如数值发散）时为 null。 */
  readonly obstacleId: string | null;
  readonly reason: string;

  constructor(message: string, details: { time: number; step: number; obstacleId?: string | null; reason: string }) {
    super(message);
    this.name = 'StabilityError';
    this.time = details.time;
    this.step = details.step;
    this.obstacleId = details.obstacleId ?? null;
    this.reason = details.reason;
  }
}
