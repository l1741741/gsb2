// 地形定义：网格字符 -> 地形规则。
// 规则是硬约束：小队移动看 walkable，电缆敷设看 cableable；
// 非法动作在引擎校验阶段被拒绝，不修改状态、不消费回合。

export const TERRAIN = Object.freeze({
  yard: {
    key: 'yard',
    char: '.',
    name: '检修空地',
    walkable: true,
    cableable: true,
    fill: '#43534b',
    fillAlt: '#485950',
    edge: '#5b6f64',
    note: '硬质空地：小队可通行，临时电缆可沿地面敷设。',
  },
  road: {
    key: 'road',
    char: 'R',
    name: '厂区道路',
    walkable: true,
    cableable: true,
    fill: '#333c47',
    fillAlt: '#37414d',
    edge: '#4d5a68',
    note: '沥青道路：小队可通行，电缆可沿电缆沟敷设。',
  },
  shrub: {
    key: 'shrub',
    char: 'S',
    name: '绿化灌木',
    walkable: true,
    cableable: false,
    fill: '#2e4b39',
    fillAlt: '#33533f',
    edge: '#41684e',
    note: '绿化带：小队可以步行穿过，但灌木下禁止敷设临时电缆，必须绕行。',
  },
  water: {
    key: 'water',
    char: 'W',
    name: '积水沟',
    walkable: false,
    cableable: false,
    fill: '#23506e',
    fillAlt: '#275a7c',
    edge: '#3f7ea6',
    note: '积水区域：人员不能进入，电缆也不能经过（溺水与漏电风险）。',
  },
  wall: {
    key: 'wall',
    char: '#',
    name: '建筑围墙',
    walkable: false,
    cableable: false,
    fill: '#2a2e36',
    fillAlt: '#30353e',
    edge: '#525a68',
    note: '建筑与围墙：实体阻挡，人员与线路都不能通过。',
  },
  bridge: {
    key: 'bridge',
    char: 'B',
    name: '架空桥架',
    walkable: true,
    cableable: true,
    fill: '#6e5836',
    fillAlt: '#7a623c',
    edge: '#9c7f4e',
    note: '架空桥架：跨越积水沟的唯一通道，小队与电缆都可经过。',
  },
});

export const TERRAIN_ORDER = ['yard', 'road', 'shrub', 'water', 'wall', 'bridge'];

const CHAR_MAP = new Map();
for (const terrain of Object.values(TERRAIN)) CHAR_MAP.set(terrain.char, terrain.key);

export function inBounds(level, x, y) {
  return Number.isInteger(x) && Number.isInteger(y)
    && x >= 0 && y >= 0 && x < level.cols && y < level.rows;
}

export function terrainKeyAt(level, x, y) {
  if (!inBounds(level, x, y)) return null;
  const char = level.map[y][x];
  return CHAR_MAP.get(char) ?? null;
}

export function terrainAt(level, x, y) {
  const key = terrainKeyAt(level, x, y);
  return key ? TERRAIN[key] : null;
}

export function cellKey(x, y) {
  return `${x},${y}`;
}

// 规范化的无向边键，保证同一相邻边无论方向都得到同一个键。
export function edgeKey(a, b) {
  const ka = cellKey(a.x, a.y);
  const kb = cellKey(b.x, b.y);
  return ka < kb ? `${ka}|${kb}` : `${kb}|${ka}`;
}

export function parseEdgeKey(key) {
  const [p, q] = String(key).split('|');
  const [x1, y1] = p.split(',').map(Number);
  const [x2, y2] = q.split(',').map(Number);
  return [{ x: x1, y: y1 }, { x: x2, y: y2 }];
}

export function isAdjacent(a, b) {
  return Math.abs(a.x - b.x) + Math.abs(a.y - b.y) === 1;
}

export const DIRS = Object.freeze({
  N: { dx: 0, dy: -1, label: '北' },
  S: { dx: 0, dy: 1, label: '南' },
  E: { dx: 1, dy: 0, label: '东' },
  W: { dx: -1, dy: 0, label: '西' },
});

export function dirBetween(a, b) {
  for (const [dir, d] of Object.entries(DIRS)) {
    if (a.x + d.dx === b.x && a.y + d.dy === b.y) return dir;
  }
  return null;
}
