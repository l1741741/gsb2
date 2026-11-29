// 关卡数据：所有坐标使用网格 [x, y]（列, 行）。
// walls     障碍格：机器人不可进入，信号线也不能以其为路径顶点
// posts     转角柱：信号线只允许在这些格点折弯（机器人可正常经过）
// jacks     接线点：只允许在这里释放 / 重新连接信号线
// terminals 端子：A、B 同时站上各自端子且线路仍连续即过关
// maxLength 信号线最大可用长度（按格边计）
export const LEVELS = [
  {
    id: 'pillar-detour',
    name: '关卡 1 · 绕柱走线',
    width: 9,
    height: 7,
    maxLength: 20,
    // 中央上下两道墙封锁中段，两台机器人必须分别沿左右转角柱
    // 绕到墙外侧的端子，线路在转角柱处折弯。
    walls: [
      [3, 1], [4, 1], [5, 1],
      [3, 2], [4, 2], [5, 2],
      [3, 4], [4, 4], [5, 4],
      [3, 5], [4, 5], [5, 5],
    ],
    posts: [
      [1, 3], [1, 0],
      [7, 3], [7, 6],
    ],
    jacks: [[1, 3], [7, 3]],
    starts: { A: [1, 3], B: [7, 3] },
    terminals: { A: [4, 0], B: [4, 6] },
  },
  {
    id: 'tight-line',
    name: '关卡 2 · 限长与回收',
    width: 9,
    height: 7,
    // 下半区被一道横墙（y=4）封住，只在 x=4 留门洞 (4,4)，门洞上下的
    // (4,3)/(4,5) 是接线点。两台初始沿 y=3 走廊直线相连（线长 6，上限 7）。
    // A 的端子在下半区 (4,6)、B 的端子在 (7,2)：任一机器人贪心向外延伸，
    // 线长立刻打满 7，后续动作全部被拒。必须让另一台沿原路回收线长、
    // 在转角柱处依次折弯，才能让两台同时到位。
    // 也可在门洞接线点释放、徒手穿门、对侧重连，自由行走格与保留线不重叠。
    maxLength: 7,
    walls: [
      [0, 4], [1, 4], [2, 4], [3, 4],
      [5, 4], [6, 4], [7, 4], [8, 4],
    ],
    posts: [
      [1, 3], [4, 3], [4, 4], [4, 5], [4, 6], [7, 3], [7, 1],
    ],
    jacks: [[4, 3], [4, 5]],
    starts: { A: [1, 3], B: [7, 3] },
    terminals: { A: [4, 6], B: [7, 2] },
  },
];

export function keyOf(cell) {
  return `${cell[0]},${cell[1]}`;
}

export function cellSet(cells) {
  return new Set(cells.map(keyOf));
}

// 规整关卡：列表转集合，并做基本一致性校验，引擎与视图共用。
export function normalizeLevel(level) {
  const inside = (x, y) => x >= 0 && y >= 0 && x < level.width && y < level.height;
  const check = (cell, label) => {
    if (!Array.isArray(cell) || cell.length !== 2 || !inside(cell[0], cell[1])) {
      throw new RangeError(`${label} cell out of board: ${cell}`);
    }
  };
  level.walls.forEach((cell) => check(cell, 'wall'));
  level.posts.forEach((cell) => check(cell, 'post'));
  level.jacks.forEach((cell) => check(cell, 'jack'));
  check(level.starts.A, 'start A');
  check(level.starts.B, 'start B');
  check(level.terminals.A, 'terminal A');
  check(level.terminals.B, 'terminal B');
  if (!Number.isInteger(level.maxLength) || level.maxLength < 1) {
    throw new RangeError('maxLength must be a positive integer');
  }
  return {
    ...level,
    wallSet: cellSet(level.walls),
    postSet: cellSet(level.posts),
    jackSet: cellSet(level.jacks),
  };
}
