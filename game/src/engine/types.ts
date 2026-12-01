/**
 * 影子机关 —— 核心类型定义。
 *
 * 设计目标：同一串操作在任何时候重放都得到完全一致的结果。
 * 因此引擎是纯数据驱动的：关卡 + 命令序列 -> 逐回合帧状态，
 * 所有规则（移动碰撞、门的开合时机、影子停留/续走、预算）都在
 * engine.ts 的固定事件顺序里结算，UI 与测试只消费这些数据。
 */

/** 四方向。坐标系：x 为列（向右增大），y 为行（向下增大）。 */
export type Dir = 'up' | 'down' | 'left' | 'right';

export const DIR_DELTA: Readonly<Record<Dir, { dx: number; dy: number }>> = {
  up: { dx: 0, dy: -1 },
  down: { dx: 0, dy: 1 },
  left: { dx: -1, dy: 0 },
  right: { dx: 1, dy: 0 },
};

export const DIR_SYMBOL: Readonly<Record<Dir, string>> = {
  up: '↑',
  down: '↓',
  left: '←',
  right: '→',
};

export interface Pos {
  x: number;
  y: number;
}

export const posKey = (p: Pos): string => `${p.x},${p.y}`;
export const samePos = (a: Pos, b: Pos): boolean => a.x === b.x && a.y === b.y;
export const clonePos = (p: Pos): Pos => ({ x: p.x, y: p.y });

/** 一个单位在一回合内的「世界动作」：移动或原地等待。 */
export type WorldAction =
  | { kind: 'move'; dir: Dir }
  | { kind: 'wait' };

/**
 * 玩家下达的全部命令。
 * rewind 是元命令：倒走 steps 个回合（帧），把世界恢复到那时的快照，
 * 并把被回滚段里的世界动作（move/wait）编成影子脚本。
 */
export type Command = WorldAction | { kind: 'rewind'; steps: number };

export const isWorldAction = (c: Command): c is WorldAction =>
  c.kind === 'move' || c.kind === 'wait';

/** 关卡定义：ASCII 网格 + 明确的倒走预算。 */
export interface LevelDef {
  id: string;
  name: string;
  /** 一句话目标说明 */
  brief: string;
  /**
   * 矩形 ASCII 地图，每行等长。
   * 字符约定：
   *   '#' 墙（不可通行）
   *   '.' 地板
   *   'P' 玩家出生点（地板）
   *   'G' 终点
   *   'a'..'z' 压力开关（踩住即按下），字母即机关组
   *   'A'..'Z' 门，与同名小写开关同组（如 'a' 控制 'A'）
   */
  grid: string[];
  /** 每关倒走预算：整局累计允许回滚的回合步数（rewind.steps 之和）。 */
  rewindBudget: number;
  /** 可选的玩法提示（展示在侧栏）。 */
  hint?: string;
}

/** 影子：按一段旧操作脚本逐回合前进的回响单位。 */
export interface ShadowState {
  /** 影子序号，从 1 开始（对应事件里的 #1、#2）。 */
  id: number;
  pos: Pos;
  /** 旧操作序列（被回滚段中的 move/wait，按原顺序）。 */
  script: WorldAction[];
  /**
   * 下一条待执行脚本动作的下标。
   * 关键规则：只有动作「真正完成」（wait，或移动成功）才前进；
   * 被门/墙挡住时不下标前进，下一回合重试同一动作（停留与继续）。
   */
  cursor: number;
  /** 脚本是否已全部执行完。结束后影子不消失，作为常驻单位继续占格、压开关。 */
  done: boolean;
  /** 诞生时所在的当前分支回合号（仅用于展示）。 */
  spawnTurn: number;
}

/** 一帧世界状态：所有会影响规则结算的东西。 */
export interface World {
  player: Pos;
  shadows: ShadowState[];
  /** 下一个影子 id（随快照一起回滚，保证重放/分支时 id 确定）。 */
  nextShadowId: number;
}

/** 引擎发出的细粒度事件；message 为可直接展示的中文描述。 */
export type EventType =
  | 'player-move'
  | 'player-wait'
  | 'player-blocked'
  | 'shadow-move'
  | 'shadow-wait'
  | 'shadow-blocked'
  | 'shadow-script-end'
  | 'switch-state'
  | 'door-state'
  | 'door-held-occupied'
  | 'rewind'
  | 'shadow-spawned'
  | 'level-complete';

export interface GameEvent {
  /** 整条当前分支内严格递增的事件序号。 */
  seq: number;
  /** 产生该事件的回合（命令序号，倒走帧也占一个回合号）。 */
  turn: number;
  type: EventType;
  message: string;
  data?: Record<string, unknown>;
}

/** 时间轴上的一个回合条目（当前分支）。 */
export interface TimelineEntry {
  turn: number;
  command: Command;
  /** 本回合按固定顺序产生的事件。 */
  events: GameEvent[];
  /** 该回合结算后的世界快照（供时间轴/回放逐帧查看）。 */
  world: World;
  /** 一行可读摘要。 */
  summary: string;
}

export type GameStatus = 'playing' | 'won';

/** 完整对局状态（引擎的 reducer 输入输出）。 */
export interface GameState {
  level: LevelDef;
  width: number;
  height: number;
  /** 当前分支已执行命令数；等于 snapshots.length - 1。 */
  turn: number;
  status: GameStatus;
  world: World;
  /**
   * 回合边界世界快照栈：snapshots[0] 为初始世界，
   * snapshots[k] 为当前分支前 k 条命令结算后的世界。
   * 倒走时按 turn - steps 定位目标并截断。
   */
  snapshots: World[];
  /** 当前分支的时间轴条目，长度等于 turn。 */
  timeline: TimelineEntry[];
  budgetTotal: number;
  budgetUsed: number;
  /** 事件 seq 计数器。 */
  eventCount: number;
  /** 当前分支全部事件（与 timeline 内事件同源，便于面板/测试断言）。 */
  events: GameEvent[];
}

/** 机关结算结果（纯派生，不存储）。 */
export interface MechanismStatus {
  /** 每组开关是否被任意单位踩住。 */
  pressed: Record<string, boolean>;
  /** 每组门是否可通行（开关压住，或门格本身被单位占用）。 */
  open: Record<string, boolean>;
  /** 门开启的原因：'switch' 开关压住 | 'occupied' 门格被占用 | 'closed'。 */
  reason: Record<string, 'switch' | 'occupied' | 'closed'>;
  /** 每组开关上的单位 id 列表（如 ['player', 'shadow#1']）。 */
  switchOccupants: Record<string, string[]>;
  /** 每组门格上的单位 id 列表。 */
  doorOccupants: Record<string, string[]>;
}
