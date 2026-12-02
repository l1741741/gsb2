// 双层石板交换 —— 纯规则引擎（不依赖 DOM / Canvas，Node 测试与浏览器界面共用）。
//
// 世界模型（题面五条要求对应的规则约定）：
// 1. 关卡由两张等大的字符地图描述上/下两层，并用 windows 声明允许交换的矩形窗口；
//    每个交换格 S 必须恰好落在一个窗口内。交换时坐标 (x,y) 不变、窗口内实体的
//    相对位置（局部形状）不变，只改变实体所属的层。
// 2. 角色 player、箱子 box 每回合都带着明确的 layer（TOP=0 表层 / BOTTOM=1 下层）；
//    墙 # 是固定在所属层的地形，永不随交换移动。交换是一次事务：先在候选状态上
//    做完整校验，只要有任何实体换层后落进墙里或关闭的门里，就返回失败且不产生
//    新状态——整个操作不会部分生效。
// 3. 压力机关 a-e 与门 A-E 按字母配对，二者可以分属不同层。门的开合是纯派生量：
//    对应机关被「同一层、同一格」上的角色或箱子压住才开；两层实际占用如何，
//    门就如何，占用消失立即关闭。
// 4. 会话层（session.js）在每个成功动作前保存完整快照并记录指令；撤销同时回退
//    快照与指令日志，被放弃的分支会被截断，回放只从初始状态严格复演当前日志。
//
// 所有规则函数都是纯函数：plan* 只返回候选 next 状态或失败结果，绝不修改传入状态。

export const TOP = 0;
export const BOTTOM = 1;
export const LAYER_NAMES = Object.freeze({ [TOP]: '表层', [BOTTOM]: '下层' });

export const DIRS = Object.freeze({
  up: Object.freeze({ x: 0, y: -1 }),
  down: Object.freeze({ x: 0, y: 1 }),
  left: Object.freeze({ x: -1, y: 0 }),
  right: Object.freeze({ x: 1, y: 0 }),
});

export const PLATE_IDS = ['a', 'b', 'c', 'd', 'e'];
const DOOR_RE = /^[A-E]$/;

export class LevelFormatError extends Error {
  constructor(message) {
    super(message);
    this.name = 'LevelFormatError';
  }
}

export function isCompiledLevel(level) {
  return level && typeof level === 'object' && Array.isArray(level.walls) && Array.isArray(level.windows);
}

function assertIntegerInRange(value, name, min, max) {
  if (!Number.isInteger(value)) throw new LevelFormatError(`${name} 必须是整数`);
  if (value < min || value > max) throw new LevelFormatError(`${name}=${value} 超出范围 [${min}, ${max}]`);
}

/**
 * 把关卡定义（字符地图 + 窗口）解析成带索引的编译关卡，并做完整性校验。
 * 接受已编译关卡（原样返回），方便会话/回放重复构造。
 */
export function parseLevel(def) {
  if (isCompiledLevel(def)) return def;
  if (!def || typeof def !== 'object') throw new LevelFormatError('关卡定义必须是对象');
  const rawLayers = def.layers;
  if (!Array.isArray(rawLayers) || rawLayers.length !== 2) {
    throw new LevelFormatError('关卡必须恰好包含两层地图 layers: [表层, 下层]');
  }
  if (!Array.isArray(rawLayers[0]) || rawLayers[0].length === 0) {
    throw new LevelFormatError('表层地图不能为空');
  }
  const height = rawLayers[0].length;
  const width = rawLayers[0][0].length;
  if (width < 3) throw new LevelFormatError('地图宽度至少为 3');

  for (const [layerIndex, rows] of rawLayers.entries()) {
    if (!Array.isArray(rows) || rows.length !== height) {
      throw new LevelFormatError(`第 ${layerIndex} 层地图行数与表层不一致`);
    }
    rows.forEach((row, y) => {
      if (typeof row !== 'string' || row.length !== width) {
        throw new LevelFormatError(`第 ${layerIndex} 层第 ${y} 行必须是长度 ${width} 的字符串`);
      }
    });
  }

  const windows = (def.windows ?? []).map((raw, id) => {
    if (!raw || typeof raw !== 'object') throw new LevelFormatError(`窗口 ${id} 定义无效`);
    for (const key of ['x', 'y', 'w', 'h']) {
      if (!Number.isInteger(raw[key])) throw new LevelFormatError(`窗口 ${id} 的 ${key} 必须是整数`);
    }
    const w = { id, x: raw.x, y: raw.y, w: raw.w, h: raw.h };
    if (w.w < 1 || w.h < 1) throw new LevelFormatError(`窗口 ${id} 的宽高必须为正`);
    assertIntegerInRange(w.x, `窗口 ${id}.x`, 0, width - 1);
    assertIntegerInRange(w.y, `窗口 ${id}.y`, 0, height - 1);
    if (w.x + w.w > width || w.y + w.h > height) {
      throw new LevelFormatError(`窗口 ${id} 超出地图边界`);
    }
    return w;
  });
  if (windows.length === 0) throw new LevelFormatError('每关至少定义一个交换窗口');

  const walls = [new Uint8Array(width * height), new Uint8Array(width * height)];
  const stations = [];
  const plates = [];
  const doors = [];
  const exits = [];
  const boxStarts = [];
  let playerStart = null;
  let boxSeq = 0;

  for (let layer = TOP; layer <= BOTTOM; layer += 1) {
    for (let y = 0; y < height; y += 1) {
      const row = rawLayers[layer][y];
      for (let x = 0; x < width; x += 1) {
        const ch = row[x];
        if (ch === '.' || ch === ' ') continue;
        if (ch === '#') {
          walls[layer][y * width + x] = 1;
        } else if (ch === 'P') {
          if (playerStart) throw new LevelFormatError('每关只能有一个角色起点 P');
          playerStart = { x, y, layer };
        } else if (ch === 'B') {
          boxStarts.push({ id: `box-${boxSeq++}`, x, y, layer });
        } else if (ch === 'S') {
          stations.push({ id: `station-${stations.length}`, x, y, layer, windowId: -1 });
        } else if (ch === 'X') {
          exits.push({ x, y, layer });
        } else if (PLATE_IDS.includes(ch)) {
          plates.push({ id: ch, x, y, layer });
        } else if (DOOR_RE.test(ch)) {
          doors.push({ id: ch.toLowerCase(), x, y, layer });
        } else {
          throw new LevelFormatError(`未知地图字符 "${ch}"（第 ${layer} 层 ${x},${y}）`);
        }
      }
    }
  }

  if (!playerStart) throw new LevelFormatError('关卡缺少角色起点 P');
  if (exits.length === 0) throw new LevelFormatError('关卡缺少出口 X');
  if (stations.length === 0) throw new LevelFormatError('关卡缺少交换格 S');

  const insideWindow = (w, x, y) => x >= w.x && x < w.x + w.w && y >= w.y && y < w.y + w.h;
  for (const station of stations) {
    const hits = windows.filter((w) => insideWindow(w, station.x, station.y));
    if (hits.length !== 1) {
      throw new LevelFormatError(
        `交换格 S(${station.x},${station.y},${LAYER_NAMES[station.layer]}) 必须恰好落在一个窗口内（当前命中 ${hits.length} 个）`,
      );
    }
    station.windowId = hits[0].id;
  }

  const plateIds = new Set(plates.map((p) => p.id));
  for (const door of doors) {
    if (!plateIds.has(door.id)) {
      throw new LevelFormatError(`门 ${door.id.toUpperCase()} 缺少配对的压力机关 ${door.id}`);
    }
  }
  for (const plate of plates) {
    if (!doors.some((d) => d.id === plate.id)) {
      throw new LevelFormatError(`压力机关 ${plate.id} 缺少配对的门 ${plate.id.toUpperCase()}`);
    }
  }

  return {
    id: def.id ?? `level-${def.name ?? 'custom'}`,
    name: def.name ?? '未命名关卡',
    hint: def.hint ?? '',
    width,
    height,
    windows,
    walls,
    stations,
    plates,
    doors,
    exits,
    playerStart,
    boxStarts,
  };
}

export function createInitialState(levelDef) {
  const level = parseLevel(levelDef);
  return {
    turn: 0,
    player: { ...level.playerStart },
    boxes: level.boxStarts.map((b) => ({ ...b })),
  };
}

export function cloneState(state) {
  return structuredClone(state);
}

// --- 坐标 / 装置查询 ---------------------------------------------------------

export function inBounds(level, x, y) {
  return x >= 0 && y >= 0 && x < level.width && y < level.height;
}

export function wallAt(level, layer, x, y) {
  if (!inBounds(level, x, y)) return true;
  return level.walls[layer][y * level.width + x] === 1;
}

export function stationAt(level, layer, x, y) {
  return level.stations.find((s) => s.layer === layer && s.x === x && s.y === y) ?? null;
}

export function doorAt(level, layer, x, y) {
  return level.doors.find((d) => d.layer === layer && d.x === x && d.y === y) ?? null;
}

export function plateAt(level, layer, x, y) {
  return level.plates.find((p) => p.layer === layer && p.x === x && p.y === y) ?? null;
}

export function exitAt(level, layer, x, y) {
  return level.exits.some((e) => e.layer === layer && e.x === x && e.y === y);
}

export function boxAtLayerCell(state, layer, x, y, exceptId = null) {
  return state.boxes.find((b) => b.layer === layer && b.x === x && b.y === y && b.id !== exceptId) ?? null;
}

/**
 * 机关是否被压住，以及被谁压住。判定严格要求同层同格：
 * 坐标相同但在另一层的角色/箱子不算占用——这是跨层门状态的核心。
 */
export function platePressed(level, state, plate) {
  const p = state.player;
  if (p.layer === plate.layer && p.x === plate.x && p.y === plate.y) {
    return { pressed: true, by: 'player' };
  }
  const box = state.boxes.find(
    (b) => b.layer === plate.layer && b.x === plate.x && b.y === plate.y,
  );
  if (box) return { pressed: true, by: box.id };
  return { pressed: false, by: null };
}

export function doorIsOpen(level, state, door) {
  const plate = level.plates.find((p) => p.id === door.id);
  if (!plate) return false;
  return platePressed(level, state, plate).pressed;
}

/** 一次性推导全部机关/门状态，供界面渲染与测试断言。 */
export function deriveMechanisms(level, state) {
  const plates = level.plates.map((plate) => ({
    ...plate,
    ...platePressed(level, state, plate),
  }));
  const doors = level.doors.map((door) => ({
    ...door,
    open: doorIsOpen(level, state, door),
  }));
  return { plates, doors };
}

export function isWon(levelDef, state) {
  const level = parseLevel(levelDef);
  const p = state.player;
  return exitAt(level, p.layer, p.x, p.y);
}

export function stateFingerprint(state) {
  // turn 也纳入指纹：回放逐步比对时可以发现回合数分歧。
  return JSON.stringify({ turn: state.turn, player: state.player, boxes: state.boxes });
}

// --- 动作规划（纯函数） ------------------------------------------------------

function failure(reason, extra = {}) {
  return { ok: false, reason, ...extra };
}

/**
 * 移动一回合：角色朝方向走一格；目标格有同层箱子时尝试推箱。
 * 任何一环被挡住则整步失败（角色与箱子都不动），失败不消耗回合。
 */
export function planMove(levelDef, state, dirName) {
  const level = parseLevel(levelDef);
  const dir = DIRS[dirName];
  if (!dir) return failure('bad-direction', { dir: dirName });

  const player = state.player;
  const tx = player.x + dir.x;
  const ty = player.y + dir.y;

  if (wallAt(level, player.layer, tx, ty)) return failure('blocked-wall', { at: { x: tx, y: ty, layer: player.layer } });
  const targetDoor = doorAt(level, player.layer, tx, ty);
  if (targetDoor && !doorIsOpen(level, state, targetDoor)) {
    return failure('blocked-door', { doorId: targetDoor.id, at: { x: tx, y: ty, layer: player.layer } });
  }

  const pushedBox = boxAtLayerCell(state, player.layer, tx, ty);
  let boxes = state.boxes;
  if (pushedBox) {
    const bx = tx + dir.x;
    const by = ty + dir.y;
    if (wallAt(level, pushedBox.layer, bx, by)) {
      return failure('box-blocked-wall', { boxId: pushedBox.id, at: { x: bx, y: by, layer: pushedBox.layer } });
    }
    const boxDoor = doorAt(level, pushedBox.layer, bx, by);
    if (boxDoor && !doorIsOpen(level, state, boxDoor)) {
      return failure('box-blocked-door', { doorId: boxDoor.id, at: { x: bx, y: by, layer: pushedBox.layer } });
    }
    if (boxAtLayerCell(state, pushedBox.layer, bx, by, pushedBox.id)) {
      return failure('box-blocked-box', { boxId: pushedBox.id, at: { x: bx, y: by, layer: pushedBox.layer } });
    }
    boxes = state.boxes.map((b) => (b.id === pushedBox.id ? { ...b, x: bx, y: by } : b));
  }

  return {
    ok: true,
    action: { type: 'move', dir: dirName },
    state: {
      turn: state.turn + 1,
      player: { ...player, x: tx, y: ty },
      boxes,
    },
    pushedBoxId: pushedBox?.id ?? null,
  };
}

function rectangleContains(win, x, y) {
  return x >= win.x && x < win.x + win.w && y >= win.y && y < win.y + win.h;
}

/**
 * 交换一回合：角色必须站在所属层的交换格上，该格绑定唯一窗口。
 * 窗口坐标范围内的所有实体（角色与箱子）整体翻转层号、坐标不变；
 * 随后对候选状态做原子校验：任一实体落点是墙或关闭的门 => 整步失败。
 */
export function planSwap(levelDef, state) {
  const level = parseLevel(levelDef);
  const player = state.player;
  const station = stationAt(level, player.layer, player.x, player.y);
  if (!station) return failure('no-station');
  const win = level.windows[station.windowId];
  if (!win) return failure('bad-window', { windowId: station.windowId });

  const flipEntity = (entity) => (
    rectangleContains(win, entity.x, entity.y)
      ? { ...entity, layer: entity.layer === TOP ? BOTTOM : TOP }
      : { ...entity }
  );

  const nextPlayer = flipEntity(player);
  const nextBoxes = state.boxes.map(flipEntity);
  const nextState = { turn: state.turn + 1, player: nextPlayer, boxes: nextBoxes };

  // 原子校验：把所有落点冲突收集起来（用于界面提示与测试断言），
  // 只要存在一个冲突就拒绝整个事务。
  const conflicts = [];
  const candidates = [
    { kind: 'player', id: 'player', entity: nextPlayer },
    ...nextBoxes.map((b) => ({ kind: 'box', id: b.id, entity: b })),
  ];
  for (const { kind, id, entity } of candidates) {
    if (wallAt(level, entity.layer, entity.x, entity.y)) {
      conflicts.push({ kind, id, reason: 'wall', x: entity.x, y: entity.y, layer: entity.layer });
      continue;
    }
    const door = doorAt(level, entity.layer, entity.x, entity.y);
    if (door && !doorIsOpen(level, nextState, door)) {
      conflicts.push({ kind, id, reason: 'door', doorId: door.id, x: entity.x, y: entity.y, layer: entity.layer });
    }
  }
  if (conflicts.length > 0) {
    return failure('swap-conflict', { conflicts, windowId: win.id });
  }

  const flippedIds = [];
  if (rectangleContains(win, player.x, player.y)) flippedIds.push('player');
  for (const b of state.boxes) {
    if (rectangleContains(win, b.x, b.y)) flippedIds.push(b.id);
  }

  return {
    ok: true,
    action: { type: 'swap' },
    state: nextState,
    windowId: win.id,
    flippedIds,
  };
}

/** 统一动作入口。action 形如 {type:'move', dir:'up'} 或 {type:'swap'}。 */
export function planAction(levelDef, state, action) {
  if (!action || typeof action !== 'object') return failure('bad-action');
  if (action.type === 'move') return planMove(levelDef, state, action.dir);
  if (action.type === 'swap') return planSwap(levelDef, state);
  return failure('unknown-action', { actionType: action.type });
}

/** 把指令归一化为可序列化、可回放的规范形式。 */
export function normalizeCommand(action) {
  if (!action || typeof action !== 'object') throw new Error('指令必须是对象');
  if (action.type === 'move') {
    if (!DIRS[action.dir]) throw new Error(`未知方向: ${String(action.dir)}`);
    return { type: 'move', dir: action.dir };
  }
  if (action.type === 'swap') return { type: 'swap' };
  throw new Error(`未知指令类型: ${String(action.type)}`);
}
