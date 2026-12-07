/**
 * 房间事件编排检查器 —— 领域模型与输入配置类型。
 *
 * 设计约定：
 * - 图是有向图，路线 = 从 startId 到 exitId 的一条简单路径（无环图中即全部路径）。
 * - 所有约束都按「实际可走路线」逐条求值；岔路与汇合后的共享段会被每条路线分别检查。
 * - 冷却距离 cooldownDistance 按路线上的房间序号差定义：同一事件出现在位置 i、j（i<j）时，
 *   必须满足 j - i >= cooldownDistance。相邻房间序号差为 1。
 */

/** 候选事件类型（事件表中的一行） */
export interface EventTypeDef {
  /** 事件类型 id，房间 allowedEvents / locks / assignment 都引用它 */
  id: string;
  /** 策划可读名称，如「补给箱」 */
  name: string;
  /** 触发成本（体力/资源），非负有限数 */
  cost: number;
  /** 冷却距离：同一路线上同事件两次出现的最小序号差（>=1） */
  cooldownDistance: number;
  /** 是否提供补给（补给窗口约束只统计为 true 的事件） */
  providesSupply: boolean;
  /** 备注，仅用于报告 */
  note?: string;
}

export type RoomRole = 'start' | 'exit' | 'fork' | 'merge' | 'branch' | 'main' | 'room';

/** 房间：有标签、可放置的事件类型白名单、可选固定事件 */
export interface RoomDef {
  id: string;
  /** 房间标签（策划可读），如「左岔·旧祠」 */
  name: string;
  /** 房间在关卡结构中的角色，仅用于报告分组 */
  role?: RoomRole;
  /** 该房间允许放置的事件类型 id（必须存在于 events） */
  allowedEvents: string[];
  /** 固定事件（锁定）。也可以在配置顶层 locks 中声明；两处冲突会报配置错误 */
  lockedEvent?: string;
  note?: string;
}

export interface EdgeDef {
  from: string;
  to: string;
}

/** 有向房间图 */
export interface GraphDef {
  name?: string;
  startId: string;
  exitId: string;
  rooms: RoomDef[];
  edges: EdgeDef[];
}

/** 约束 1：任意连续 windowSize 个房间中至少 minSupply 份补给 */
export interface SupplyWindowConstraint {
  type: 'supply-window';
  windowSize: number;
  minSupply: number;
}

/** 约束 2：同一条路线上相邻房间不得放置相同事件 */
export interface NoAdjacentRepeatConstraint {
  type: 'no-adjacent-repeat';
}

/** 约束 3：启用事件表中每个事件的 cooldownDistance 冷却距离 */
export interface EventCooldownConstraint {
  type: 'event-cooldown';
}

/** 约束 4：每条路线的全程成本（路线上所有房间事件成本之和）落在 [min, max] */
export interface CostRangeConstraint {
  type: 'cost-range';
  min: number;
  max: number;
}

export type ConstraintDef =
  | SupplyWindowConstraint
  | NoAdjacentRepeatConstraint
  | EventCooldownConstraint
  | CostRangeConstraint;

export const CONSTRAINT_TYPES = [
  'supply-window',
  'no-adjacent-repeat',
  'event-cooldown',
  'cost-range',
] as const;

export type ConstraintType = (typeof CONSTRAINT_TYPES)[number];

/** 完整输入配置（也可作为发布配置的载体：发布时写入 assignment） */
export interface CheckConfig {
  /** 配置格式版本，当前为 1 */
  configVersion: number;
  /** 关卡/配置唯一 id，用于报告与产物文件名 */
  id: string;
  title?: string;
  /** 复现种子：数字按 uint32 使用；字符串经 FNV-1a 哈希为 uint32 */
  seed?: number | string;
  graph: GraphDef;
  events: EventTypeDef[];
  constraints: ConstraintDef[];
  /** 锁定表：roomId -> eventId（少数固定房间） */
  locks?: Record<string, string>;
  /** 可选：待检查的现成安排 roomId -> eventId；缺省时按 seed 确定性生成 */
  assignment?: Record<string, string>;
  solver?: {
    /** CSP 搜索节点上限，默认 300000 */
    maxNodes?: number;
  };
  /**
   * 仅配置加载器识别：覆盖文件指向的基础配置相对路径。
   * 例如两个场景配置共享同一份 demo-level.json。
   */
  base?: string;
}

/** 违规定位信息 */
export interface ViolationLocation {
  kind: 'window' | 'pair' | 'cooldown' | 'cost';
  /** 触发位置在路线房间序列中的下标（窗口起点 / 对的起点） */
  startIndex?: number;
  endIndex?: number;
  /** 直接涉及的房间序列（窗口房间 / 相邻对 / 同事件出现位置） */
  roomIds: string[];
}

/** 一条可复查的违规：带完整路线序列与触发条件 */
export interface Violation {
  /** 稳定代码，等于约束 type */
  code: ConstraintType | 'missing-assignment';
  /** 人类可读标题 */
  title: string;
  /** 一句话结论 */
  message: string;
  /** 命中的路线 id */
  routeId: string;
  /** 路线可读标签，如「路线 1 · 经左岔·林径」 */
  routeLabel: string;
  /** 违规路线的完整房间序列（roomId） */
  routeRoomIds: string[];
  /** 违规触发位置 */
  location: ViolationLocation;
  /** 逐步核对用的触发条件描述 */
  trigger: string;
  /** 结构化证据（成本明细、各房间事件等） */
  evidence?: Record<string, unknown>;
}

/** 求解结果状态 */
export type SolveStatus = 'solution' | 'unsat' | 'limit';

export interface SolveResult {
  status: SolveStatus;
  /** 可行安排（覆盖全部房间；不在路线上的房间取域内首选） */
  assignment?: Record<string, string>;
  /** 搜索节点数 */
  nodes: number;
  /** 被剪枝的节点数 */
  pruned: number;
  /** 求解耗时毫秒（由调用方计时也可，这里由 solver 内部记录） */
  elapsedMs: number;
}
