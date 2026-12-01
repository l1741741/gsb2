/**
 * 仓桥起重机俯视回合练习 —— 核心类型定义。
 *
 * 整个游戏是纯离散状态机：引擎不读取时间、不依赖动画、不产生随机数。
 * 渲染层只负责把 GameState 画出来（动画插值也只发生在渲染层）。
 */

/** 两台吊车的标识：A = 1 号轨（上轨），B = 2 号轨（下轨）。 */
export type CraneId = 'A' | 'B';
export const CRANE_IDS: readonly CraneId[] = ['A', 'B'];

/** 动作种类。每个成功执行的动作恰好消耗 1 步；失败动作不改变状态、不耗步。 */
export type ActionKind =
  | 'move' // 单机沿轨道移动一格（携带所挂箱子）
  | 'raise' // 单机吊钩升高一级
  | 'lower' // 单机吊钩降低一级
  | 'grab' // 挂钩 / 抓取
  | 'release' // 落放（普通箱做承托校验；单件挂钩的大件端做脱钩）
  | 'handover' // 交接：在交接工位把 solo 箱交给另一台吊车
  | 'syncMove' // 双机共同托举大件时同步平移一格
  | 'syncRaise' // 双机同步升高
  | 'syncLower' // 双机同步降低
  | 'syncRelease'; // 双机同步落放大件

export type Action =
  | { kind: 'move'; crane: CraneId; dx: -1 | 1 }
  | { kind: 'raise'; crane: CraneId }
  | { kind: 'lower'; crane: CraneId }
  | { kind: 'grab'; crane: CraneId; boxId?: BoxId }
  | { kind: 'release'; crane: CraneId }
  | { kind: 'handover'; from: CraneId; to: CraneId }
  | { kind: 'syncMove'; dx: -1 | 1 }
  | { kind: 'syncRaise' }
  | { kind: 'syncLower' }
  | { kind: 'syncRelease' };

export type BoxId = string;
export type PitId = string;
export type LevelId = string;

/** 轴对齐矩形（格坐标，整数）。x/y 为左上角（最小格），w/d 为格数。 */
export interface Rect {
  x: number;
  y: number;
  w: number;
  d: number;
}

/** 坑位（指定目标槽）。坑底承托面高程为 -1，普通地面承托面高程为 0。 */
export interface PitDef extends Rect {
  id: PitId;
  label: string;
  /** 该坑位指定接收的箱子（也可在 BoxDef.target 上双向声明）。 */
  target?: BoxId;
}

/** 交接工位：位于第 x 列，两座轨道在该列通过交接桥连通。 */
export interface HandoverStation {
  id: string;
  x: number;
  label: string;
}

/**
 * 箱子静态定义。
 * - w/d：俯视占地（格），体现“不同尺寸”。
 * - h：竖直方向占用的层數（默认 1）。
 * - x/y/z：初始左上角格坐标与底面高程（地面箱 z=0）。
 * - heavy：双机大件，必须由两台吊车分别挂在 mounts 指定的两端。
 * - mounts：大件两端挂钩点相对箱子左上角的格偏移（{ox,oy}）与对应吊车。
 */
export interface BoxDef extends Rect {
  id: BoxId;
  label: string;
  h: number;
  z: number;
  color: string;
  target?: PitId;
  heavy?: boolean;
  mounts?: Array<{ crane: CraneId; ox: number; oy: number }>;
  note?: string;
}

export interface CraneInit {
  /** 吊车在轨道轴向上的初始列。 */
  x: number;
  /** 吊钩初始高程（空钩高度；挂箱时等于箱顶高程 z + h）。 */
  lift: number;
}

export interface LevelDef {
  id: LevelId;
  name: string;
  tagline: string;
  brief: string;
  /** 棋盘列数 / 行数。 */
  cols: number;
  rows: number;
  /** 两条轨道所在的行（俯视下的水平轨道）。 */
  railA: number;
  railB: number;
  /** 双机在轨道轴向上的 canonical 左右次序：A 必须始终不越过 B（xA <= xB，对齐允许）。 */
  handovers: HandoverStation[];
  pits: PitDef[];
  boxes: BoxDef[];
  cranes: Record<CraneId, CraneInit>;
  /** 教学提示。 */
  tips: string[];
}

/** 吊钩与箱子的连接关系。offset 为挂钩格相对箱子左上角的偏移（抓取瞬间固定）。 */
export interface Grip {
  boxId: BoxId;
  /**
   * solo：单机独立吊运的普通箱；
   * end：大件的一端挂钩（大件可能尚未双机就位，也可能已耦合）。
   */
  kind: 'solo' | 'end';
  offsetX: number;
  offsetY: number;
}

export interface CraneState {
  id: CraneId;
  x: number;
  lift: number;
  grip: Grip | null;
}

export type BoxStatus = 'grounded' | 'carried' | 'coupled';

export interface BoxState {
  id: BoxId;
  /** 当前左上角格坐标（被吊运时随挂钩平移）。 */
  x: number;
  y: number;
  /** 箱子底面高程（0 = 地面顶面，-1 = 坑底）。 */
  z: number;
  status: BoxStatus;
}

/** 完整可序列化游戏状态。 */
export interface GameState {
  levelId: LevelId;
  /** 已成功执行的动作数（步数）。失败动作不计入。 */
  steps: number;
  status: 'playing' | 'won';
  cranes: Record<CraneId, CraneState>;
  boxes: Record<BoxId, BoxState>;
}

/** 规则校验失败码（用于 UI 与测试断言）。 */
export type ErrorCode =
  | 'UNKNOWN_ACTION'
  | 'OUT_OF_BOUNDS'
  | 'CRANE_CROSS'
  | 'HOIST_LIMIT'
  | 'CRANE_BUSY'
  | 'CRANE_EMPTY'
  | 'GRAB_NO_BOX'
  | 'GRAB_HEIGHT_MISMATCH'
  | 'GRAB_ALIGNMENT'
  | 'BOX_COLLISION'
  | 'TERRAIN_BLOCK'
  | 'HEAVY_NEEDS_PAIR'
  | 'HEAVY_SOLO_COMMAND'
  | 'NOT_COUPLED'
  | 'HANDOVER_NOT_STATION'
  | 'HANDOVER_RECEIVER_BUSY'
  | 'HANDOVER_HEIGHT_MISMATCH'
  | 'HANDOVER_CONFLICT'
  | 'RELEASE_OVERLAP'
  | 'RELEASE_UNSUPPORTED'
  | 'WIN_ALREADY';

export interface ActionResult {
  ok: boolean;
  /** 成功时为推进后的新状态（纯函数：输入状态不会被修改）。 */
  state?: GameState;
  code?: ErrorCode;
  /** 中文冲突原因，可直接展示给玩家。 */
  reason?: string;
  /** 与冲突相关的格子（渲染层可高亮）。 */
  cells?: Array<{ x: number; y: number }>;
  /** 本次动作是否首次达成通关。 */
  won?: boolean;
}

/** 一条确定性回放记录：关卡 id + 有序动作日志。 */
export interface ReplayLog {
  levelId: LevelId;
  actions: Action[];
  /** 可选的方案名称（内置通关方案 / 玩家录制）。 */
  name?: string;
}
