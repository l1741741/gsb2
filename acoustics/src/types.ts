/**
 * 离线听觉预览工具的输入类型定义。
 * 所有时间单位为毫秒（非负整数刻度），衰减量与响度均为非负数值。
 */

/** 频段：低段 / 高段 */
export type Band = 'low' | 'high';
export const BANDS: readonly Band[] = ['low', 'high'];

export type Ms = number;
export type NonNeg = number;

/** 简化平面坐标（单位任意，约定非负） */
export interface Point {
  x: number;
  y: number;
}

/**
 * 门事件：到达时刻 t 起门处于 open 状态。
 * 事件按 t 升序排列；同一时刻的多个事件按数组顺序逐条生效，数组靠后者胜出。
 */
export interface DoorEvent {
  t: Ms;
  open: boolean;
  /** 可选备注，便于报告复算 */
  note?: string;
}

/**
 * 边 = 两个房间之间的门洞/通道。
 * - 不填 oneWay 时双向可通；填写后仅允许 oneWay.from -> oneWay.to。
 * - events 为空（或缺失）表示门始终开启；initiallyOpen 给出初始状态。
 * - 声波在“进入门洞”的时刻读取门状态，经过 delay 毫秒后到达下一房间，
 *   并按 attenuation 扣减两个频段的响度。
 */
export interface Edge {
  id: string;
  a: string;
  b: string;
  oneWay?: { from: string; to: string };
  initiallyOpen?: boolean;
  events?: DoorEvent[];
  /** 传播用时（毫秒） */
  delay: Ms;
  /** 穿过该边的每频段衰减量 */
  attenuation: Record<Band, NonNeg>;
  label?: string;
}

export interface RoomNode {
  id: string;
  label: string;
  pos: Point;
}

/**
 * 监听员位置时间线：按 t 升序排列。
 * 时刻 t 的位置 = 最后一个 entry.t <= t 所在房间；t 早于首项时停留在首项房间。
 * 移动在刻度瞬间完成（简化模型）。
 */
export interface ListenerTimelineEntry {
  t: Ms;
  room: string;
}

export interface ListenerConfig {
  id: string;
  label: string;
  /** 每频段听阈：响度 >= 阈值才可能听见 */
  thresholds: Record<Band, NonNeg>;
  timeline: ListenerTimelineEntry[];
}

export interface SoundEvent {
  id: string;
  label: string;
  /** 发声时刻 */
  t: Ms;
  /** 发声房间 */
  room: string;
  /** 发射响度（每频段） */
  level: Record<Band, NonNeg>;
  /** 回声合并窗口（毫秒）；0 表示不合并，每个时刻各自成窗 */
  echoWindow: Ms;
}

export interface Scene {
  name: string;
  rooms: RoomNode[];
  edges: Edge[];
  listeners: ListenerConfig[];
  sounds: SoundEvent[];
}
