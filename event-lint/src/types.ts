/**
 * 动画事件校验工具的输入 / 输出类型定义。
 *
 * 时间约定：
 * - 主时钟（master clock）以「帧」为单位，恒为单调递增的实数。
 * - 每条动画自带帧率 fps 与总时长 durationFrames（帧数）。事件边界用整数帧表示，
 *   采用左闭右开区间：区间事件 [start, end) 在播放头抵达 start 时进入，越过 end 时退出。
 * - 播放头内部使用「解包坐标」u = iteration * duration + localFrame，
 *   循环回绕不会让坐标倒退，因此跨越循环边界与普通跨帧走同一条枚举逻辑。
 */

/** 帧坐标，整数表示事件边界，允许实数表示变速后的播放头位置。 */
export type Frame = number;
/** 动作名（进入/退出动作的标识），由使用方的效果系统解释，本工具只负责排序与记账。 */
export type ActionName = string;
export type AnimationId = string;
export type GroupId = string;
export type EventId = string;
export type LayerId = string;

/** 单帧通知事件：播放头（任一方向）恰好经过 frame 时触发。 */
export interface NotifyEventDef {
  id: EventId;
  kind: 'notify';
  /** 触发帧，需满足 0 <= frame < durationFrames。 */
  frame: Frame;
  group: GroupId;
  /** 覆盖组上配置的默认动作；通知事件只有「动作」，没有进入/退出之分。 */
  action?: ActionName;
}

/** 持续状态事件：左闭右开 [startFrame, endFrame)。 */
export interface RangeEventDef {
  id: EventId;
  kind: 'range';
  startFrame: Frame;
  endFrame: Frame;
  group: GroupId;
  /** 进入动作（播放头从区间外进入 [start, end) 时执行）。 */
  enterAction?: ActionName;
  /** 退出动作（播放头离开区间时执行，包括切走 / 反向 / 循环回绕）。 */
  exitAction?: ActionName;
}

export type EventDef = NotifyEventDef | RangeEventDef;

/**
 * 触发组：同一条动画里可被多个事件复用的策略配置。
 * 混合（blend）时，组是归属判定与效果排序的最小单位。
 */
export interface GroupDef {
  id: GroupId;
  /**
   * 每循环执行次数：用于配置自检与异常判定。
   * 通知事件默认按「每个循环经过该帧的次数」核算；区间事件通常为 1。
   * 若一次循环内同组实际生效次数与此不符，报告会给出 anomaly。
   */
  firesPerLoop: number;
  /** 组默认进入动作（事件未单独配置时使用）。 */
  enterAction?: ActionName;
  /** 组默认退出动作。 */
  exitAction?: ActionName;
  /** 通知事件的默认动作。 */
  action?: ActionName;
  /**
   * 混合时事件跟随哪条动画。
   * - 'old'：交接前由旧动画驱动，交接时刻把活跃状态（及后续事件）移交给新动画。
   * - 'new'：混合一开始就只认新动画的播放头。
   * 不参与混合的动画上该字段可省略。
   */
  follow?: 'old' | 'new';
  /**
   * 交接时机：'start' 在混合开始时交接，'end' 在混合窗口结束时交接。
   * follow='new' 且 switchAt='start'（默认组合）等价于混合开始即移交。
   */
  switchAt?: 'start' | 'end';
}

export interface AnimationDef {
  id: AnimationId;
  fps: number;
  durationFrames: Frame;
  /** 非循环动画反向播放到第 0 帧后钳住；循环动画按 durationFrames 回绕。 */
  loop: boolean;
  groups: GroupDef[];
  events: EventDef[];
}

/** 推进播放头（可为负表示反向；frames=0 只推进主时钟，不产生事件）。 */
export interface AdvanceCmd {
  t: 'advance';
  frames: Frame;
  layer?: LayerId;
}
/** 临时调速，倍率可为负（倒放）或 0（暂停）；对当前层立即生效。 */
export interface RateCmd {
  t: 'rate';
  rate: number;
  layer?: LayerId;
}
/**
 * 跳转：只对齐状态，不回放跨过的事件（被跨过的事件以 skipped 留痕）。
 * 与 advance 的区别在报告中以 record.cause='jump' 显式标注。
 */
export interface JumpCmd {
  t: 'jump';
  animation: AnimationId;
  frame: Frame;
  iteration?: number;
  layer?: LayerId;
}
/** 直接切换动作：无混合窗口，旧层全部持续状态立即退出。 */
export interface SwitchCmd {
  t: 'switch';
  animation: AnimationId;
  startFrame?: Frame;
  iteration?: number;
  layer?: LayerId;
}
/**
 * 带混合的切换：混合窗口时长为 blendFrames（主时钟帧）。
 * 组的 follow / switchAt 决定每段时间事件归谁驱动、何时交接。
 */
export interface BlendCmd {
  t: 'blend';
  animation: AnimationId;
  startFrame?: Frame;
  iteration?: number;
  blendFrames: Frame;
  layer?: LayerId;
}
/** 停止一层：该层所有活跃持续状态以 cause='stop' 退出。 */
export interface StopCmd {
  t: 'stop';
  layer?: LayerId;
}

export type Command = AdvanceCmd | RateCmd | JumpCmd | SwitchCmd | BlendCmd | StopCmd;

export interface ScenarioInput {
  /** 报告使用的主时钟帧率（仅用于把帧换算成秒展示，不影响事件序列）。 */
  masterFps?: number;
  animations: AnimationDef[];
  /** 初始层在 t=0 播放的动画与位置。 */
  initial: { animation: AnimationId; frame?: Frame; iteration?: number; layer?: LayerId };
  commands: Command[];
  /**
   * 可选：被测引擎自己产出的观测日志。提供后报告会与参考序列逐条对齐，
   * 标记 duplicate（引擎多发）、missing（引擎漏发）、unexpected（对不上）。
   */
  observations?: Observation[];
}

export interface Observation {
  /** 主时钟帧（来自引擎日志，允许与参考时间略有出入，按序对齐）。 */
  at: Frame;
  eventId: EventId;
  effect: 'enter' | 'exit' | 'fire';
  action?: ActionName;
}

export type RecordCause =
  | 'play'        // 正常播放跨过边界
  | 'reverse'     // 反向播放跨过边界
  | 'loop'        // 循环回绕（进入下一迭代）
  | 'jump'        // 跳转落位导致的状态对齐
  | 'switch'      // 无混合切换
  | 'blend'       // 混合窗口内交接
  | 'stop'        // 层被停止
  | 'initial';    // t=0 初始状态对齐

export type Classification =
  | 'normal'      // 常规一次
  | 'reentry'     // 预期重入：新循环 / 反向回穿 / 真实状态翻转
  | 'duplicate'   // 重复触发：本迭代已消费过该边界且无状态翻转
  | 'skipped';    // 跳转中被跨过、未执行

export interface EventRecord {
  /** 全局序号，确定性生成，重放同一输入结果一致。 */
  seq: number;
  /** 主时钟帧。 */
  at: Frame;
  layer: LayerId;
  animation: AnimationId;
  /** 触发时所在的循环迭代（0 起）。 */
  iteration: number;
  eventId: EventId;
  group: GroupId;
  effect: 'enter' | 'exit' | 'fire';
  action: ActionName | null;
  cause: RecordCause;
  classification: Classification;
  /** 触发处的解包坐标 u（用于核对循环回绕）。 */
  coord: Frame;
  /** 是否真正执行了动作。非归属层遍历、skipped 记录为 false。 */
  executed: boolean;
  /** 混合期归属：旧层 / 新层；非混合场景为 null。 */
  owner: 'old' | 'new' | null;
  note?: string;
}

export interface ActiveState {
  /** 该快照对应的主时钟帧。 */
  at: Frame;
  layer: LayerId;
  group: GroupId;
  eventId: EventId;
  animation: AnimationId;
  /** 当前解包坐标。 */
  coord: Frame;
  /** 进入该状态的记录序号。 */
  enteredSeq: number;
  owner: 'old' | 'new' | null;
}

export type AnomalyLevel = 'error' | 'warning';

export interface Anomaly {
  level: AnomalyLevel;
  code: string;
  message: string;
  eventId?: EventId;
  group?: GroupId;
  animation?: AnimationId;
  seq?: number;
}

export interface ObservationDiff {
  /** 引擎观测与参考序列对齐后的结论。 */
  matched: number;
  /** 参考里有、观测里没有。 */
  missing: EventRecord[];
  /** 观测里有、参考里没有（典型即「命中盒连开两次」的第二次）。 */
  unexpected: Array<Observation & { reason: string }>;
  /** 同边界重复且未带来状态翻转的观测。 */
  duplicate: Array<Observation & { refSeq: number }>;
}

export interface Report {
  tool: 'animation-event-lint';
  version: 1;
  masterFps: number;
  generatedAt: string | null;
  scenario: {
    animations: Array<{ id: AnimationId; fps: number; durationFrames: Frame; loop: boolean }>;
    commandCount: number;
  };
  /** 配置自检问题（不含任何回放结果时也可能存在）。 */
  lint: Anomaly[];
  /** 确定性事件序列，浏览器与 CLI 对同一输入产出完全相同的内容。 */
  records: EventRecord[];
  /** 每条主时钟推进后留存的活跃持续状态快照（时间轴逐帧回放用）。 */
  activeTimeline: ActiveState[];
  /** 回放过程中发现的异常（次数不符、重复触发等）。 */
  anomalies: Anomaly[];
  /** 仅当输入带 observations 时存在。 */
  observationDiff?: ObservationDiff;
  stats: {
    executed: number;
    skipped: number;
    duplicate: number;
    reentry: number;
    rangeActiveAtEnd: number;
  };
}
