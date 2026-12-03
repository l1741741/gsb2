/**
 * 关卡校验器的类型定义。
 *
 * 坐标约定（与 Canvas 2D 一致）：
 * - 世界坐标单位为像素，x 向右、y 向下；
 * - 矩形一律用左上角 + 宽高描述（{ x, y, w, h }）；
 * - 时间单位为秒，校验按固定步长 dt 离散，第 k 步对应 t = k * dt。
 *
 * 为了让搜索状态空间有限且重放逐位一致，物理内部使用定点整数：
 * 1 世界像素 = Q 个内部单位（Q = 1000）。所有碰撞、位移、状态键都在
 * 整数域完成；JSON 里的浮点参数只在载入时换算一次。
 */

export const SCHEMA_VERSION = 1 as const;
export const ENGINE_NAME = 'gsb2-level-validator';
export const ENGINE_VERSION = '1.0.0';
/** 定点精度：1px = FIXED_SCALE 个内部单位 */
export const FIXED_SCALE = 1000;

/* ------------------------------------------------------------------ */
/* 关卡 JSON（作者面对的输入）                                          */
/* ------------------------------------------------------------------ */

export interface Vec2 {
  x: number;
  y: number;
}

export interface RectSpec {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** 周期运动模式：sine 余弦往返；pingpong 三角波往返 */
export type MotionMode = 'sine' | 'pingpong';

export interface PlatformMotion {
  /** 运动轴，目前只支持水平或垂直 */
  axis: 'x' | 'y';
  /** 坐标极值（左上角在该轴上的坐标），a <= b */
  range: [number, number];
  /** 周期（秒），一个完整往返 */
  period: number;
  /** 相位偏移（秒）：本地时间 u = mod(t + phase, period) */
  phase?: number;
  mode?: MotionMode;
}

export interface PlatformSpec extends RectSpec {
  id: string;
  label?: string;
  /** 缺省为静止台面 */
  motion?: PlatformMotion;
}

/** 周期内的启用窗口，单位秒，相对调度本地时间（半开区间 [start, end)） */
export interface ActiveWindow {
  start: number;
  end: number;
}

export interface BarrierSchedule {
  period: number;
  /** 相位偏移（秒），拖动相位滑块改的就是它 */
  phase?: number;
  activeWindows: ActiveWindow[];
}

export interface BarrierSpec extends RectSpec {
  id: string;
  label?: string;
  schedule: BarrierSchedule;
}

export interface CharacterSpec {
  width: number;
  height: number;
  /** 水平最大速度 px/s（每个 tick 的水平位移由它与 dt 决定） */
  moveSpeed: number;
  /** 跳跃初速度大小 px/s（y 向下，起跳为负） */
  jumpVelocity: number;
  /** 重力加速度 px/s^2（正值，向下） */
  gravity: number;
  /** 最大下落速度 px/s */
  maxFallSpeed: number;
}

/** 入口：feet 点，x 为角色中心，y 为脚底所在的支撑面高度 */
export interface EntranceSpec {
  x: number;
  y: number;
}

export interface SearchOptions {
  /** 搜索最多展开的状态节点数，超过则判为 search-limited */
  maxNodes?: number;
  /** 额外的 tick 深度上限（默认由 timeLimit/dt 决定） */
  maxTicks?: number;
  /**
   * 搜索备忘录的位置栅格（像素）。0 表示精确定点键（默认，最严格但状态多）；
   * 2 表示按 2px 栅格合并时空键以加速穷尽搜索。物理与回放始终是精确定点。
   */
  cellPx?: number;
}

export interface LevelFile {
  schemaVersion: typeof SCHEMA_VERSION;
  id: string;
  name: string;
  description?: string;
  tick: { dt: number };
  /** 时限（秒），路线必须在此时限内到达出口 */
  timeLimit: number;
  bounds: { width: number; height: number };
  character: CharacterSpec;
  entrance: EntranceSpec;
  exit: RectSpec;
  platforms: PlatformSpec[];
  barriers: BarrierSpec[];
  search?: SearchOptions;
}

/* ------------------------------------------------------------------ */
/* 解析后的内部表示（全部定点整数 / 预计算时间序列）                     */
/* ------------------------------------------------------------------ */

/** 定点整数矩形 */
export interface QRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface QCharacterDynamics {
  w: number;
  h: number;
  /** 每 tick 水平位移（dir=+1），Q 单位 */
  moveDx: number;
  /** 起跳瞬间每 tick 垂直位移（负值），Q 单位 */
  jumpDy: number;
  /** 每 tick 速度增量（加到 per-tick 垂直位移上），Q 单位 */
  gravityStep: number;
  /** 下落速度上限（每 tick 位移），Q 单位 */
  maxFallDy: number;
}

export interface ResolvedPlatform {
  id: string;
  label: string;
  motion: PlatformMotion | null;
  /** rects[tick] = 该 tick 时刻台面矩形（Q），长度 maxTicks + 1 */
  rects: QRect[];
}

export interface ResolvedBarrier {
  id: string;
  label: string;
  rect: QRect;
  periodTicks: number;
  phaseTicks: number;
  /** 启用窗口（tick，半开） */
  windows: Array<{ start: number; end: number }>;
  /** activeAt[tick]：该 tick 时刻挡板是否启用 */
  activeAt: boolean[];
}

export interface EffectiveSearch {
  maxNodes: number;
  maxTicks: number;
  cellPx: number;
}

/** 传给搜索/回放的完整输入快照；报告与回放共用它 */
export interface ResolvedLevel {
  engineVersion: string;
  dt: number;
  timeLimit: number;
  maxTicks: number;
  bounds: QRect;
  character: QCharacterDynamics;
  entrance: { x: number; y: number };
  exit: QRect;
  platforms: ResolvedPlatform[];
  barriers: ResolvedBarrier[];
  search: EffectiveSearch;
  /** 解析过程中发现的配置问题（不致命，但作者应知道） */
  warnings: string[];
  /** 原始 JSON 的规范化指纹（不含搜索预算之外的易变信息） */
  sourceFingerprint?: string;
}

/* ------------------------------------------------------------------ */
/* 动作、状态、帧、报告                                                  */
/* ------------------------------------------------------------------ */

export type Dir = -1 | 0 | 1;

/** 一个固定步长上的输入：水平意图 + 是否在本步按下跳跃 */
export interface Action {
  dir: Dir;
  jump: 0 | 1;
}

/**
 * 搜索枚举的动作顺序。右向动作在前：BFS 首次到达出口时的父链
 * 更倾向于“一直向右推进”的自然路线（顺序只影响 tie-break，不影响完备性）。
 */
export const ALL_ACTIONS: readonly Action[] = [
  { dir: 1, jump: 0 },
  { dir: 1, jump: 1 },
  { dir: 0, jump: 0 },
  { dir: 0, jump: 1 },
  { dir: -1, jump: 0 },
  { dir: -1, jump: 1 },
];

/** 物理状态（tick k 结束/开始时的角色；坐标为左上角 Q 整数） */
export interface SimState {
  tick: number;
  x: number;
  y: number;
  /** 垂直方向每 tick 位移（Q，向下为正） */
  vy: number;
  grounded: boolean;
  /** 当前支撑台面 id；grounded 为 false 时为 null */
  support: string | null;
}

export interface FrameBarrierState {
  id: string;
  active: boolean;
}

/** 回放中的一帧（tick 时刻的完整画面数据，坐标已转回像素） */
export interface Frame {
  tick: number;
  t: number;
  /** 角色左上角（像素） */
  x: number;
  y: number;
  /** 角色中心 x / 脚底 y（像素），便于绘制 */
  cx: number;
  feetY: number;
  vyPxPerSec: number;
  grounded: boolean;
  support: string | null;
  /** 到达本帧所执行的动作（第 0 帧为初始状态，action 为 null） */
  action: Action | null;
  barriers: FrameBarrierState[];
}

export type Verdict = 'found' | 'impossible' | 'search-limited';

/** 一次被挡板挡住的具体尝试（来自真实可达状态的扩张） */
export interface BlockedSegment {
  barrierId: string;
  tick: number;
  t: number;
  action: Action;
  /** 角色左上角运动线段起点/终点（像素） */
  from: Vec2;
  to: Vec2;
  /** 挡板当时的矩形（像素） */
  barrierRect: RectSpec;
}

export interface BlockedGroup {
  barrierId: string;
  /** 该挡板相关的被挡尝试总数 */
  count: number;
  firstTick: number;
  lastTick: number;
  /** 去重后采样的具体路段（最多 12 条，按 tick 分布） */
  segments: BlockedSegment[];
}

/** 最后可达的时空位置（BFS 确实访问过的状态，不是几何猜测） */
export interface ReachPoint {
  tick: number;
  t: number;
  x: number;
  y: number;
  cx: number;
  feetY: number;
  grounded: boolean;
  support: string | null;
  /** 从该状态出发被挡板挡住的次数 */
  blockedAttempts: number;
  /** 该状态到出口触发区的最近距离（像素） */
  distanceToExit: number;
}

export interface WaitSegment {
  startTick: number;
  endTick: number;
  duration: number;
  supportId: string;
  /** 这段等待是否发生在周期运动台面上 */
  onMovingPlatform: boolean;
}

export interface Route {
  actions: Action[];
  lengthTicks: number;
  duration: number;
  exitTick: number;
  waitSegments: WaitSegment[];
}

export interface ProofInfo {
  kind: 'exhausted' | 'deadline';
  exploredNodes: number;
  expandedNodes: number;
  transitions: number;
  ticksExplored: number;
  reachableStates: number;
  /** 本次穷尽使用的搜索栅格（像素）；0 为精确定点键 */
  cellPx?: number;
}

export interface LimitInfo {
  kind: 'max-nodes' | 'max-ticks';
  value: number;
  exploredNodes: number;
  ticksExplored: number;
}

export interface Diagnostics {
  blockedGroups: BlockedGroup[];
  lastReachable: ReachPoint[];
  /** 分层抽样的可达状态（供浏览器画可达足迹），像素坐标 */
  reachableSample: ReachPoint[];
  reachableCount: number;
  proof?: ProofInfo;
  limit?: LimitInfo;
}

export interface ValidationReport {
  schemaVersion: typeof SCHEMA_VERSION;
  engineVersion: string;
  /** 当前输入（含覆盖参数与搜索预算）的指纹；UI 用它识别过期结果 */
  inputFingerprint: string;
  levelId: string;
  levelName: string;
  verdict: Verdict;
  /** 人类可读的结论说明 */
  summary: string;
  stats: {
    elapsedMs: number;
    exploredNodes: number;
    expandedNodes: number;
    transitions: number;
    ticksExplored: number;
  };
  /** 报告与回放共用的同一套输入快照 */
  input: ResolvedLevel;
  route: Route | null;
  /** 用同一 input + route.actions 按固定步长重放得到的帧 */
  frames: Frame[];
  diagnostics: Diagnostics;
  warnings: string[];
}
