// 双层石板交换游戏核心引擎。
// 纯逻辑、无 DOM 依赖：浏览器界面与 node:test 规则测试共用这一份代码。
//
// 世界模型：
// - 两张等大的网格层：TOP(0) 表层、BOTTOM(1) 下层。
// - 墙体固定于所属层，永不移动；交换格 S、压力机关 a-e、门 A-E、出口 X
//   是固定装置，同样锚定在所属层。
// - 角色恰好有一个，箱子若干；角色与箱子每一回合都明确落在某一层某一格。
// - 交换窗口由关卡定义（矩形列表）。角色站在交换格上才能发起交换：
//   窗口内的所有实体（角色与箱子）整体换到另一层，格子坐标不变，
//   相互位置（局部形状）保持不变。
// - 交换是原子的：若换层后任何实体会落进墙里或关闭的门里，
//   整个操作作废，状态不变，绝不部分生效。

export const TOP = 0;
export const BOTTOM = 1;

export const DIRS = Object.freeze({
  up: Object.freeze({ x: 0, y: -1 }),
  down: Object.freeze({ x: 0, y: 1 }),
  left: Object.freeze({ x: -1, y: 0 }),
  right: Object.freeze({ x: 1, y: 0 }),
});

const PLATE_RE = /^[a-e]$/;
const DOOR_RE = /^[A-E]$/;

function idx(width, x, y) {
  return y * width + x;
}

export function parseLevel(def) {
  if (!def || typeof def !== 'object') throw new TypeError('level definition is required');
  const { layers } = def;
  if (!Array.isArray(layers) || layers.length !== 2) {
    throw new TypeError('level needs exactly two layers (top and bottom)');
  }
  if (layers[0].length === 0) throw new TypeError('layer rows must not be empty');
  const height = layers[0].length;
  const width = layers[0][0].length;
  for (const rows of layers) {
    if (!Array.isArray(rows) || rows.length !== height || rows.some((r) => typeof r !== 'string' || r.length !== width)) {
      throw new TypeError('both layers must be congruent rectangles of strings');
    }
  }

  const windows = (def.windows ?? []).map((w, id) => {
    for (const key of ['x', 'y', 'w', 'h']) {
      if (!Number.isInteger(w[key])) throw new TypeError(`window ${id} needs integer ${key}`);
    }
    if (w.w < 1 || w.h < 1 || w.x < 0 || w.y < 0 || w.x + w.w > width || w.y + w.h > height) {
      throw new RangeError(`window ${id} is out of bounds`);
    }
    return { id, x: w.x, y: w.y, w: w.w, h: w.h };
  });

  const walls = [new Uint8Array(width * height), new Uint8Array(width * height)];
  const swapTiles = [];
  const plates = [];
  const doors = [];
  const exits = [];
  const boxes = [];
  let player = null;

  for (let layer = 0; layer < 2; layer += 1) {
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const ch = layers[layer][y][x];
        if (ch === '.' || ch === ' ') continue;
        if (ch === '#') {
          walls[layer][idx(width, x, y)] = 1;
        } else if (ch === 'P') {
          if (player) throw new TypeError('level needs exactly one player start');
          player = { x, y, layer };
        } else if (ch === 'B') {
          boxes.push({ x, y, layer });
        } else if (ch === 'S') {
          swapTiles.push({ x, y, layer, window: -1 });
        } else if (ch === 'X') {
          exits.push({ x, y, layer });
        } else if (PLATE_RE.test(ch)) {
          plates.push({ id: ch, x, y, layer });
        } else if (DOOR_RE.test(ch)) {
          doors.push({ id: ch.toLowerCase(), x, y, layer });
        } else {
          throw new TypeError(`unknown level char "${ch}" at layer ${layer} (${x},${y})`);
        }
      }
    }
  }
  if (!player) throw new TypeError('level needs a player start P');
  if (exits.length === 0) throw new TypeError('level needs at least one exit X');

  const insideWindow = (w, x, y) => x >= w.x && x < w.x + w.w && y >= w.y && y < w.y + w.h;
  for (const tile of swapTiles) {
    const hits = windows.filter((w) => insideWindow(w, tile.x, tile.y));
    if (hits.length !== 1) {
      throw new TypeError(`swap tile at (${tile.x},${tile.y}) layer ${tile.layer} must lie inside exactly one window`);
    }
    tile.window = hits[0].id;
  }
  for (const door of doors) {
    if (!plates.some((p) => p.id === door.id)) {
      throw new TypeError(`door ${door.id.toUpperCase()} has no matching plate`);
    }
  }

  return {
    name: def.name ?? 'untitled',
    width,
    height,
    windows,
    swapTiles,
    plates,
    doors,
    exits,
    playerStart: player,
    boxStarts: boxes,
    walls,
  };
}

function snapshot(state) {
  return {
    turn: state.turn,
    player: { ...state.player },
    boxes: state.boxes.map((b) => ({ ...b })),
  };
}

export function createGame(levelDef) {
  const level = levelDef.walls ? levelDef : parseLevel(levelDef);
  const state = {
    turn: 0,
    player: { ...level.playerStart },
    boxes: level.boxStarts.map((b) => ({ ...b })),
  };
  return { level, state, history: [], log: [] };
}

export function boxAt(state, layer, x, y) {
  return state.boxes.find((b) => b.layer === layer && b.x === x && b.y === y) ?? null;
}

export function doorAt(level, layer, x, y) {
  return level.doors.find((d) => d.layer === layer && d.x === x && d.y === y) ?? null;
}

export function wallAt(level, layer, x, y) {
  if (x < 0 || y < 0 || x >= level.width || y >= level.height) return true;
  return level.walls[layer][idx(level.width, x, y)] === 1;
}

export function platePressed(level, state, plate) {
  const p = state.player;
  if (p.layer === plate.layer && p.x === plate.x && p.y === plate.y) return true;
  return state.boxes.some((b) => b.layer === plate.layer && b.x === plate.x && b.y === plate.y);
}

// 门状态完全由两层实际占用推导：对应机关被压住（角色或箱子站在机关所属层格上）则开。
export function doorOpen(level, state, door) {
  const plate = level.plates.find((p) => p.id === door.id);
  return platePressed(level, state, plate);
}

export function solidAt(level, state, layer, x, y) {
  if (wallAt(level, layer, x, y)) return true;
  const door = doorAt(level, layer, x, y);
  return door !== null && !doorOpen(level, state, door);
}

export function isWon(level, state) {
  const p = state.player;
  return level.exits.some((e) => e.layer === p.layer && e.x === p.x && e.y === p.y);
}

function commit(game, action, nextState) {
  game.history.push({ state: snapshot(game.state), action });
  game.state = nextState;
  game.log.push(action);
  return { ok: true };
}

export function move(game, dirName) {
  const dir = DIRS[dirName];
  if (!dir) throw new TypeError(`unknown direction "${dirName}"`);
  const { level, state } = game;
  const p = state.player;
  const nx = p.x + dir.x;
  const ny = p.y + dir.y;
  if (solidAt(level, state, p.layer, nx, ny)) return { ok: false, reason: 'blocked' };

  let boxes = state.boxes;
  const box = boxAt(state, p.layer, nx, ny);
  if (box) {
    const bx = nx + dir.x;
    const by = ny + dir.y;
    if (solidAt(level, state, box.layer, bx, by) || boxAt(state, box.layer, bx, by)) {
      return { ok: false, reason: 'box-blocked' };
    }
    // 箱子被推动时停留在原层，层号不变。
    boxes = state.boxes.map((b) => (b === box ? { ...b, x: bx, y: by } : b));
  }

  const next = {
    turn: state.turn + 1,
    player: { ...p, x: nx, y: ny },
    boxes,
  };
  return commit(game, { type: 'move', dir: dirName }, next);
}

export function swap(game) {
  const { level, state } = game;
  const p = state.player;
  const tile = level.swapTiles.find((t) => t.layer === p.layer && t.x === p.x && t.y === p.y);
  if (!tile) return { ok: false, reason: 'no-swap-tile' };
  const win = level.windows[tile.window];
  const inside = (x, y) => x >= win.x && x < win.x + win.w && y >= win.y && y < win.y + win.h;

  // 窗口内所有实体整体换层：坐标不变，相互位置（局部形状）不变。
  const flip = (e) => (inside(e.x, e.y) ? { ...e, layer: 1 - e.layer } : { ...e });
  const next = {
    turn: state.turn + 1,
    player: flip(p),
    boxes: state.boxes.map(flip),
  };

  // 原子校验：任何实体落到墙里或关闭的门里，整个交换作废。
  for (const e of [next.player, ...next.boxes]) {
    if (wallAt(level, e.layer, e.x, e.y)) return { ok: false, reason: 'wall-collision' };
  }
  for (const e of [next.player, ...next.boxes]) {
    const door = doorAt(level, e.layer, e.x, e.y);
    if (door && !doorOpen(level, next, door)) return { ok: false, reason: 'door-collision' };
  }

  return commit(game, { type: 'swap', window: tile.window }, next);
}

export function applyAction(game, action) {
  if (action.type === 'move') return move(game, action.dir);
  if (action.type === 'swap') return swap(game);
  throw new TypeError(`unknown action type "${action.type}"`);
}

// 撤销一回合：恢复上一状态并截断行动日志，
// 之后的新行动会覆盖被放弃的分支，回放永远只复演当前这条时间线。
export function undo(game) {
  const prev = game.history.pop();
  if (!prev) return false;
  game.state = prev.state;
  game.log.pop();
  return true;
}

// 从初始状态严格复演行动日志；任何一步不合法即视为回放分歧。
export function replay(levelDef, log) {
  const game = createGame(levelDef);
  for (let i = 0; i < log.length; i += 1) {
    const result = applyAction(game, log[i]);
    if (!result.ok) return { ok: false, at: i, reason: result.reason, game };
  }
  return { ok: true, game };
}

// 确定性状态指纹，用于校验回放是否走出另一局。
export function hashState(state) {
  return JSON.stringify({
    turn: state.turn,
    player: state.player,
    boxes: state.boxes,
  });
}
