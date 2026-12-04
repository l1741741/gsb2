/**
 * 防守模式刷怪推演器 —— 类型定义。
 *
 * 所有时间均以整数节拍（tick）为单位，从 0 开始计数。
 * 本文件只包含可被 Node 原生 type stripping 处理的 TypeScript 语法：
 * 不使用 enum、namespace、参数属性等需要代码生成的特性。
 */

/** 敌人类型：每个实例占用的容量与存活节拍数。 */
export interface EnemyTypeDef {
  id: string;
  /** 单个敌人占用的容量，正整数。 */
  capacity: number;
  /** 存活节拍数（从实际刷出的节拍起算），正整数。 */
  lifespan: number;
}

/** 路线容量与封闭时间段。 */
export interface RouteDef {
  id: string;
  /** 该路线的容量上限，非负整数（0 表示不允许任何敌人存在）。 */
  capacity: number;
  /** 封闭区间列表，闭区间 [from, to]，区间内不允许刷出新敌人。 */
  closures: TimeRange[];
}

/** 闭区间时间范围。 */
export interface TimeRange {
  from: number;
  to: number;
}

/**
 * 刷怪候选组合：一次带权选择的最小单位。
 * members 中的敌人在同一次刷怪中整体刷出、整体失败或整体延期。
 */
export interface CandidateDef {
  id: string;
  /** 非负整数权重；0 表示该候选永远不会被选中。 */
  weight: number;
  /** 组合内容：敌人类型 id -> 数量。 */
  members: Record<string, number>;
}

/** 时间段：闭区间 [from, to] 内每个生效节拍都产生一次刷怪请求。 */
export interface TimeWindowDef {
  id: string;
  from: number;
  to: number;
  /** 该时段允许的候选组合 id 列表（权重在候选定义内）。 */
  candidates: string[];
}

/** 当没有任何候选可容纳时的延期策略。 */
export interface DeferPolicyDef {
  /** 每次延期后，计划节拍向后推移的节拍数，正整数。 */
  retryDelay: number;
  /** 相对原计划节拍允许等待的最长节拍数；超过则放弃，非负整数。 */
  maxWait: number;
}

/** 完整推演配置。 */
export interface SimConfig {
  /** 用于带权随机选择的种子，非负整数。 */
  seed: number;
  /** 推演总节拍数，推演节拍为 0 .. horizon-1。 */
  horizon: number;
  /** 全场同时存活敌人的容量上限，非负整数。 */
  globalCapacity: number;
  /** 每个节拍单路线最多新放出的敌人数（实例数，不是组合数），正整数。 */
  maxSpawnsPerTickPerRoute: number;
  enemyTypes: EnemyTypeDef[];
  routes: RouteDef[];
  candidates: CandidateDef[];
  windows: TimeWindowDef[];
  deferPolicy: DeferPolicyDef;
}

/** 带配置路径的校验错误，路径形如 `routes[0].closures[1].to`。 */
export interface ConfigError {
  path: string;
  message: string;
}

/** 事件类型。 */
export type EventKind = 'spawn' | 'defer' | 'abandon' | 'expire';

/** 刷怪决策时一条容量限制的快照，用于事件详情还原“当时的限制”。 */
export interface LimitSnapshot {
  /** 限制项名称，例如 `global` 或 `route:alpha`。 */
  scope: string;
  /** 限制值。 */
  limit: number;
  /** 决策时的已用量。 */
  used: number;
  /** 该候选需要的增量。 */
  required: number;
  /** 是否通过。 */
  ok: boolean;
}

/** 一次延期或放弃记录的原因。 */
export interface RejectReason {
  /** 机器可读的原因代码。 */
  code:
    | 'route-closed'
    | 'no-positive-weight'
    | 'global-capacity'
    | 'route-capacity'
    | 'route-tick-rate'
    | 'max-wait-exceeded';
  /** 人类可读的说明。 */
  message: string;
  /** 决策时刻的限制快照（容量/节拍速率类原因时给出）。 */
  limits?: LimitSnapshot[];
}

/** 推演事件。 */
export interface SimEvent {
  /** 全局自增序号，从 0 开始，严格按发生顺序分配。 */
  seq: number;
  kind: EventKind;
  /** 事件发生节拍。 */
  tick: number;
  /** 来源路线 id。 */
  routeId: string;
  /** 来源时间段 id。 */
  windowId: string;
  /** 选中的候选 id（expire 事件为空）。 */
  candidateId: string | null;
  /** 该请求最初计划的节拍；expire 事件为敌人实际刷出的节拍。 */
  plannedTick: number;
  /** 已经历的延期次数。 */
  deferCount: number;
  /** 实际刷出/到期的敌人实例列表；defer/abandon 时尚未选定候选，固定为空数组。 */
  enemies: EnemyInstance[];
  /** 延期或放弃的原因（仅 defer/abandon）。 */
  reason: RejectReason | null;
  /** 刷出决策时的全部限制快照（仅 spawn）。 */
  limits: LimitSnapshot[];
}

/** 一个敌人实例的运行时记录。 */
export interface EnemyInstance {
  /** 实例在一次推演内的唯一编号。 */
  instanceId: number;
  typeId: string;
  routeId: string;
  /** 实际刷出节拍。 */
  spawnTick: number;
  /** 容量释放节拍。 */
  expireTick: number;
  capacity: number;
}

/** 单路线单节拍的占用采样。 */
export interface OccupancySample {
  tick: number;
  routeId: string;
  /** 本节拍处理完刷怪后的占用容量。 */
  usedCapacity: number;
  capacity: number;
  /** 本节拍处理完后仍存活的敌人数。 */
  aliveCount: number;
}

/** 一次完整推演的结果。 */
export interface SimResult {
  config: SimConfig;
  events: SimEvent[];
  occupancy: OccupancySample[];
  /** 统计摘要。 */
  stats: SimStats;
}

export interface SimStats {
  spawned: number;
  deferred: number;
  abandoned: number;
  expired: number;
  /** 按候选 id 统计实际刷出次数。 */
  spawnsByCandidate: Record<string, number>;
}

/** 两份结果的差异定位。 */
export interface ResultDiff {
  /** 第一处不同事件在事件列表中的下标；完全一致时为 -1。 */
  firstDifferenceIndex: number;
  /** 左侧事件（下标越界时为 null）。 */
  left: SimEvent | null;
  /** 右侧事件（下标越界时为 null）。 */
  right: SimEvent | null;
  /** 人类可读的差异说明。 */
  message: string;
}
