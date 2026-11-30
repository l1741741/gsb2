import type {
  StaticLevel,
  GameState,
  Vec2,
  AdvanceResult,
  StepTrace,
  Box,
} from './types.ts';
import { Tile, Direction } from './types.ts';

export const DIR_VECTORS: Record<Direction, Vec2> = {
  [Direction.Up]: { x: 0, y: -1 },
  [Direction.Down]: { x: 0, y: 1 },
  [Direction.Left]: { x: -1, y: 0 },
  [Direction.Right]: { x: 1, y: 0 },
};

const clone = <T>(value: T): T => structuredClone(value);

export function boxAt(state: GameState, x: number, y: number): Box | undefined {
  return state.boxes.find((b) => b.x === x && b.y === y);
}

/** 门当前是否对移动关闭（关闭中的门 == 墙） */
export function doorClosedAt(level: StaticLevel, state: GameState, x: number, y: number): boolean {
  for (const [doorId, at] of level.doors) {
    if (at.x === x && at.y === y) return !state.doorsOpen[doorId];
  }
  return false;
}

/** 依据实体位置重算开关板与门的状态。门含“让开”规则：占用中不夹人。 */
export function refreshMechanisms(level: StaticLevel, state: GameState): void {
  const occupied = (at: Vec2): boolean =>
    (state.player.x === at.x && state.player.y === at.y) ||
    state.boxes.some((b) => b.x === at.x && b.y === at.y);

  const groupActive: Record<string, boolean> = {};
  for (const [group, cells] of level.plates) {
    // 组内任意一块板被占用即激活（重量触发，人或箱子都算）
    groupActive[group] = cells.some(occupied);
  }
  state.platesActive = groupActive;

  for (const [doorId, at] of level.doors) {
    const group = level.doorGroup.get(doorId)!;
    const wanted = groupActive[group] === true;
    if (wanted) {
      state.doorsOpen[doorId] = true;
    } else if (occupied(at)) {
      // 门要关但仍被占用：让开，等格空后的下一次刷新再关
      state.doorsOpen[doorId] = true;
    } else {
      state.doorsOpen[doorId] = false;
    }
  }
}

export function createInitialState(level: StaticLevel): GameState {
  const state: GameState = {
    player: { id: 'player', ...level.playerStart },
    boxes: level.boxStarts.map((at, i) => ({ id: `box-${i}`, x: at.x, y: at.y })),
    platesActive: {},
    doorsOpen: {},
    turnCount: 0,
    won: false,
  };
  for (const doorId of level.doors.keys()) state.doorsOpen[doorId] = false;
  refreshMechanisms(level, state);
  return state;
}

/** 静态阻挡：墙与关闭的门。开门、地板、冰、挡板、开关板、停靠格均可进入。 */
function solidAt(level: StaticLevel, state: GameState, x: number, y: number): boolean {
  if (x < 0 || y < 0 || x >= level.width || y >= level.height) return true;
  const tile = level.tiles[y][x];
  if (tile === Tile.Wall) return true;
  if (tile === Tile.Door && doorClosedAt(level, state, x, y)) return true;
  return false;
}

/**
 * 尝试让某个实体朝方向移动一格；前面是箱子则递归推动。
 * 角色与箱子永远不能互相穿过、不能共占一格：任何一环推不动，整条链都不动。
 * 返回是否移动成功；成功时实体位置已更新，并追加 move 轨迹。
 */
function moveOne(
  level: StaticLevel,
  state: GameState,
  entityId: string,
  from: Vec2,
  dir: Direction,
  trace: StepTrace[],
): boolean {
  const v = DIR_VECTORS[dir];
  const target: Vec2 = { x: from.x + v.x, y: from.y + v.y };

  if (solidAt(level, state, target.x, target.y)) {
    trace.push({ kind: 'blocked', actorId: entityId, from: { ...from }, to: target });
    return false;
  }
  const pushedBox = boxAt(state, target.x, target.y);
  if (pushedBox) {
    // 先递归推箱子；箱子推不动则玩家同样不能进入该格
    const ok = moveOne(level, state, pushedBox.id, { x: pushedBox.x, y: pushedBox.y }, dir, trace);
    if (!ok) return false;
  }

  const isPlayer = entityId === state.player.id;
  const actor = isPlayer
    ? state.player
    : state.boxes.find((b) => b.id === entityId)!;
  trace.push({ kind: 'move', actorId: entityId, from: { ...from }, to: { ...target } });
  actor.x = target.x;
  actor.y = target.y;
  return true;
}

function entityOnIce(level: StaticLevel, x: number, y: number): boolean {
  return level.tiles[y]?.[x] === Tile.Ice;
}

function allGoalsCovered(level: StaticLevel, state: GameState): boolean {
  return level.goals.every((g) => state.boxes.some((b) => b.x === g.x && b.y === g.y));
}

/**
 * 推进一个回合（一次按键）。
 * 滑行规则对普通地面 / 冰面 / 挡板一致：每次只尝试推进一格；
 * 玩家落在冰面上就保持动量继续滑，落在地板、挡板、停靠格、开门、开关板上即停。
 * 玩家在冰上续滑并顶着箱子时，箱子随玩家一起沿冰滑行；
 * 任何一环被挡住整条链原地停住，绝不共格或穿墙。
 */
export function advanceTurn(
  level: StaticLevel,
  previous: GameState,
  direction: Direction,
): AdvanceResult {
  const state = clone(previous);
  const trace: StepTrace[] = [];
  let moved = false;

  let sliding = true;
  while (sliding) {
    const from: Vec2 = { x: state.player.x, y: state.player.y };
    const ok = moveOne(level, state, state.player.id, from, direction, trace);
    if (!ok) {
      sliding = false;
      break;
    }
    moved = true;
    refreshMechanisms(level, state);

    // 玩家当前所在格决定动量：冰上续滑，其余可通行格停稳
    sliding = entityOnIce(level, state.player.x, state.player.y);
  }

  state.turnCount = previous.turnCount + 1;
  const won = allGoalsCovered(level, state);
  state.won = won;

  // trace 补一条 stop，标明回合自然停稳的位置
  trace.push({
    kind: 'stop',
    actorId: state.player.id,
    from: { x: state.player.x, y: state.player.y },
    to: { x: state.player.x, y: state.player.y },
  });

  return { state, trace, moved, won };
}

/**
 * 依据初始状态与轨迹确定性重放整个回合。
 * 只消费轨迹中的 move 事件，每格后重算机关；不读取动画时间，
 * 因此任何帧率下重放结果都与当时记录的状态一致。
 */
export function replayTurn(
  level: StaticLevel,
  initial: GameState,
  trace: StepTrace[],
): GameState {
  const state = clone(initial);
  for (const step of trace) {
    if (step.kind !== 'move') continue;
    if (step.actorId === state.player.id) {
      state.player.x = step.to.x;
      state.player.y = step.to.y;
    } else {
      const box = state.boxes.find((b) => b.id === step.actorId);
      if (!box) throw new Error(`重放失败：未知实体 ${step.actorId}`);
      box.x = step.to.x;
      box.y = step.to.y;
    }
    refreshMechanisms(level, state);
  }
  state.turnCount = initial.turnCount + 1;
  state.won = allGoalsCovered(level, state);
  return state;
}
