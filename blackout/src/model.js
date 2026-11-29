// 停电检修练习：静态模型、坐标工具与关卡校验。
// 本模块不含回合结算逻辑，结算见 engine.js。

export const TILE = Object.freeze({
  FLOOR: 'floor', // 可通行、可布线
  WALL: 'wall', // 不可通行、不可布线
  WATER: 'water', // 不可通行、不可布线；被通电水泵排干后变为 floor
});

export const TILE_CHARS = Object.freeze({
  '.': TILE.FLOOR,
  '#': TILE.WALL,
  '~': TILE.WATER,
});

export const DEVICE = Object.freeze({
  CHECKPOINT: 'checkpoint', // 检查点：全部通电即胜利
  LIGHT: 'light', // 非必要负载：可断开以省电
  PUMP: 'pump', // 水泵：通电后排干相邻一格积水
  RELAY: 'relay', // 依赖中继：前置设备通电时本设备才工作
});

export const SOURCE = Object.freeze({
  GENERATOR: 'generator', // 固定电源：不耗电，永不耗尽
  BATTERY: 'battery', // 临时电源：按回合消耗电量
});

export const ILLEGAL_REASON = Object.freeze({
  BAD_SQUAD: 'bad_squad',
  BAD_TARGET: 'bad_target',
  TOO_FAR: 'too_far',
  BLOCKED: 'blocked',
  WATER: 'water',
  EDGE_WATER: 'edge_water',
  EDGE_WALL: 'edge_wall',
  EDGE_FIXED: 'edge_fixed',
  SAME_CELL: 'same_cell',
  GAME_OVER: 'game_over',
});

export class IllegalActionError extends Error {
  constructor(reason, message) {
    super(message);
    this.name = 'IllegalActionError';
    this.reason = reason;
  }
}

export function key(x, y) {
  return `${x},${y}`;
}

export function parseKey(cellKey) {
  const [x, y] = cellKey.split(',').map(Number);
  return { x, y };
}

// 边以两端格子的 key 按字典序拼接，保证同一条边只有一个标识。
export function edgeKey(a, b) {
  const left = key(a.x, a.y);
  const right = key(b.x, b.y);
  return left < right ? `${left}|${right}` : `${right}|${left}`;
}

export function parseEdge(edge) {
  const [left, right] = edge.split('|');
  return { a: parseKey(left), b: parseKey(right) };
}

export function isOrthogonal(a, b) {
  return Math.abs(a.x - b.x) + Math.abs(a.y - b.y) === 1;
}

export function tileAt(level, x, y) {
  if (y < 0 || y >= level.tiles.length) return TILE.WALL;
  const row = level.tiles[y];
  if (x < 0 || x >= row.length) return TILE.WALL;
  return TILE_CHARS[row[x]] ?? TILE.WALL;
}

// 当前地形可能混用两种表示：原始字符（'.'/'#'/'~'）与引擎改写后的类型常量（TILE.*）。
// 本函数对两者都做归一化，供通行判定与渲染使用。
export function currentTileAt(levelOrTiles, x, y) {
  const tiles = levelOrTiles.tiles ?? levelOrTiles;
  if (y < 0 || y >= tiles.length) return TILE.WALL;
  const row = tiles[y];
  if (x < 0 || x >= row.length) return TILE.WALL;
  const raw = row[x];
  return TILE_CHARS[raw] ?? (Object.values(TILE).includes(raw) ? raw : TILE.WALL);
}

// 通行/布线判定。currentTiles 是引擎内可能已被水泵改写过的当前地形：
// 原始为积水、当前已变为地板的格子视为已排干，可通行可布线。
export function passable(level, currentTiles, x, y) {
  const original = tileAt(level, x, y);
  if (original === TILE.WALL) return false;
  if (original === TILE.WATER) return currentTileAt(currentTiles, x, y) === TILE.FLOOR;
  return true;
}

export function cableAllowed(level, currentTiles, x, y) {
  // 线缆要求该格当前可通行（积水未排干时同样禁止布线）。
  return passable(level, currentTiles, x, y);
}

function assert(condition, message) {
  if (!condition) throw new Error(`invalid level: ${message}`);
}

// 关卡在首次进入引擎前做一次结构校验，错误尽早暴露。
export function validateLevel(level) {
  assert(level && typeof level.id === 'string' && level.id.length > 0, 'id required');
  assert(Array.isArray(level.tiles) && level.tiles.length > 0, 'tiles must be a non-empty array');
  const width = level.tiles[0].length;
  assert(width > 0, 'tiles must have non-empty rows');
  level.tiles.forEach((row, y) => {
    assert(row.length === width, `row ${y} width differs from row 0`);
    for (const char of row) {
      assert(Object.hasOwn(TILE_CHARS, char), `unknown tile char "${char}"`);
    }
  });

  const inGrid = (cell) => cell && Number.isInteger(cell.x) && Number.isInteger(cell.y)
    && cell.x >= 0 && cell.x < width && cell.y >= 0 && cell.y < level.tiles.length;
  const cells = new Map();
  const claim = (cell, owner) => {
    assert(inGrid(cell), `${owner} outside grid`);
    const cellKey = key(cell.x, cell.y);
    assert(!cells.has(cellKey), `cell ${cellKey} occupied by both ${cells.get(cellKey)} and ${owner}`);
    cells.set(cellKey, owner);
  };

  assert(Array.isArray(level.sources) && level.sources.length > 0, 'at least one source required');
  for (const source of level.sources) {
    assert(Object.values(SOURCE).includes(source.kind), `unknown source kind ${source.kind}`);
    claim(source, `source ${source.id}`);
    if (source.kind === SOURCE.BATTERY) {
      assert(Number.isFinite(source.charge) && source.charge > 0, `battery ${source.id} needs positive charge`);
    }
  }

  assert(Array.isArray(level.devices) && level.devices.length > 0, 'at least one device required');
  const deviceIds = new Set();
  let checkpointCount = 0;
  for (const device of level.devices) {
    assert(Object.values(DEVICE).includes(device.kind), `unknown device kind ${device.kind}`);
    assert(!deviceIds.has(device.id), `duplicate device id ${device.id}`);
    deviceIds.add(device.id);
    claim(device, `device ${device.id}`);
    assert(Number.isInteger(device.load) && device.load >= 0, `device ${device.id} load must be a non-negative integer`);
    if (device.kind === DEVICE.CHECKPOINT) checkpointCount += 1;
    if (device.kind === DEVICE.RELAY) {
      assert(device.requires, `relay ${device.id} needs a requires entry`);
    }
    if (device.kind === DEVICE.PUMP) {
      assert(inGrid(device.drains), `pump ${device.id} drains target outside grid`);
      assert(tileAt(level, device.drains.x, device.drains.y) === TILE.WATER,
        `pump ${device.id} must target a water tile`);
    }
  }
  assert(checkpointCount > 0, 'at least one checkpoint required');
  for (const device of level.devices) {
    if (device.requires) {
      assert(deviceIds.has(device.requires), `device ${device.id} requires unknown device ${device.requires}`);
    }
  }

  assert(Array.isArray(level.squads) && level.squads.length === 2, 'exactly two squads required');
  for (const squad of level.squads) {
    assert(typeof squad.id === 'string' && squad.id.length > 0, `squad id missing`);
    claim(squad, `squad ${squad.id}`);
    assert(tileAt(level, squad.x, squad.y) !== TILE.WALL, `squad ${squad.id} cannot start inside a wall`);
  }

  const checkEdge = (edge, owner) => {
    const { a, b } = parseEdge(edge);
    assert(inGrid(a) && inGrid(b), `${owner} edge outside grid`);
    assert(isOrthogonal(a, b), `${owner} edge must connect orthogonal neighbours`);
    assert(tileAt(level, a.x, a.y) !== TILE.WALL && tileAt(level, b.x, b.y) !== TILE.WALL,
      `${owner} edge cannot touch a wall`);
  };
  for (const edge of level.wires ?? []) checkEdge(edge, 'wire');
  for (const edge of level.fixedWires ?? []) checkEdge(edge, 'fixed wire');
  const wireSet = new Set(level.wires ?? []);
  for (const edge of level.fixedWires ?? []) {
    assert(!wireSet.has(edge), `edge ${edge} listed as both wire and fixed wire`);
  }
}
