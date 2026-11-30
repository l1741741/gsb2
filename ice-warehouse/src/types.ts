/**
 * 纯数据类型定义：引擎不依赖 DOM / Canvas，可在 Node 中直接测试。
 */

/** 地砖种类（静态地形）；用 const 对象 + 字面量联合，兼容 Node strip-types */
export const Tile = {
  /** 墙：任何对象不可进入 */
  Wall: 'wall',
  /** 普通地面：滑入即停 */
  Floor: 'floor',
  /** 冰面：保持动量继续滑行 */
  Ice: 'ice',
  /** 挡板：可进入的停止格，效果同普通地面但视觉不同 */
  Bumper: 'bumper',
  /** 开关板：可通行，被任意对象占用时激活 */
  Plate: 'plate',
  /** 门：关时与墙等价，开时与普通地面等价 */
  Door: 'door',
  /** 停靠格（目标点），可通行 */
  Goal: 'goal',
} as const;
export type Tile = (typeof Tile)[keyof typeof Tile];

/** 四个方向，向量为格子坐标增量 */
export const Direction = {
  Up: 'up',
  Down: 'down',
  Left: 'left',
  Right: 'right',
} as const;
export type Direction = (typeof Direction)[keyof typeof Direction];

export interface Vec2 {
  x: number;
  y: number;
}

export interface Entity {
  id: string;
  x: number;
  y: number;
}

export interface Box extends Entity {}

export interface Player extends Entity {}

/** 关卡静态定义 */
export interface LevelDef {
  id: string;
  name: string;
  /** 每行等长的字符地图，字符含义见 parseLevel */
  rows: string[];
  hint?: string;
}

/** 解析后的静态地形（不含任何运行期状态） */
export interface StaticLevel {
  def: LevelDef;
  width: number;
  height: number;
  tiles: Tile[][];
  /** 门 id -> 所在格子 */
  doors: Map<string, Vec2>;
  /** 门 id -> 控制它的开关组 id */
  doorGroup: Map<string, string>;
  /** 开关组 id -> 组内开关板格子 */
  plates: Map<string, Vec2[]>;
  /** 停靠格列表 */
  goals: Vec2[];
  playerStart: Vec2;
  boxStarts: Vec2[];
}

/** 一次单格推进的结果（用于逐格回放） */
export interface StepTrace {
  kind: 'move' | 'blocked' | 'stop';
  /** 本步移动的实体 id；blocked 时为尝试移动者 */
  actorId: string;
  from: Vec2;
  to: Vec2;
}

/** 一个回合（一次按键）产生的完整记录 */
export interface TurnRecord {
  /** 回合开始时的完整状态快照（用于撤销） */
  before: GameState;
  direction: Direction;
  /** 逐格轨迹，回放只依赖它与初始状态，与动画帧率无关 */
  trace: StepTrace[];
  /** 回合结束后的完整状态 */
  after: GameState;
  /** 该回合是否让玩家真正移动了至少一格 */
  moved: boolean;
}

export interface GameState {
  player: Player;
  boxes: Box[];
  /** 开关组 id -> 是否激活（被占用） */
  platesActive: Record<string, boolean>;
  /**
   * 门 id -> 是否打开。
   * 门允许“让开”：开关松开时若门格仍被占用，门保持打开直到格空。
   */
  doorsOpen: Record<string, boolean>;
  turnCount: number;
  won: boolean;
}

/** 引擎推进一回合的结果 */
export interface AdvanceResult {
  state: GameState;
  trace: StepTrace[];
  moved: boolean;
  won: boolean;
}
