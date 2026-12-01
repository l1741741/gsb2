// 原创关卡定义（虚构的“青岚园区”停电检修演练，不对应任何真实组织或地点）。
//
// 每张关卡包含：
//   map     地形字符网格（. 空地 / R 道路 / S 灌木 / W 积水 / # 墙 / B 桥架）
//   devices 电源、手动刀闸、自动接触器、检查点与非必要负载
//   teams   两支小队的出生点与配色
//   demo    标准解法指令序列（由路径构建器生成，全部通过引擎校验，可用于自动演示与测试）
//
// 关卡设计意图：
//   L1 首接检查点 —— 教学：移动、逐段敷设、刀闸、双检查点。
//   L2 桥架渡水   —— 地形限制：积水/灌木/墙的通行与电缆规则；接触器 K1 同回合依赖响应。
//   L3 舍负保检   —— 电池预算紧张且照明灯塔/排水泵已预接通电，必须先派人断开非必要负载。
//   L4 环路迷局   —— 围墙/水道迷宫、K1→K2 接触器链、一段不接电源的孤立环路干扰。

import { dirBetween } from '../engine/terrain.js';

const moveCmd = (team, dir) => ({ t: 'move', team, dir });
const layCmd = (team, a, b) => ({ t: 'cable', team, a: { ...a }, b: { ...b }, op: 'lay' });
const switchCmd = (team, id) => ({ t: 'switch', team, id });
const loadCmd = (team, id) => ({ t: 'load', team, id });

// 沿格子路径步行（每格一条移动指令）。cells[0] 必须是小队当前所在格。
export function walkPath(team, cells) {
  const commands = [];
  for (let i = 1; i < cells.length; i += 1) {
    commands.push(moveCmd(team, dirBetween(cells[i - 1], cells[i])));
  }
  return commands;
}

// 边敷边走：从 cells[0]（小队当前格）出发，对每条相邻边先“敷设电缆”
// （操作时小队位于该边起点），再移动到下一格；最后一段敷完后小队停在倒数第二格。
export function layPath(team, cells) {
  const commands = [];
  for (let i = 1; i < cells.length; i += 1) {
    commands.push(layCmd(team, cells[i - 1], cells[i]));
    if (i < cells.length - 1) {
      commands.push(moveCmd(team, dirBetween(cells[i - 1], cells[i])));
    }
  }
  return commands;
}

// 敷设到目标设备格的最后一段后，再走进设备格（用于就地操作刀闸/负载）。
function layToDeviceAndEnter(team, cells) {
  const last = cells[cells.length - 1];
  const before = cells[cells.length - 2];
  return [
    ...layPath(team, cells),
    moveCmd(team, dirBetween(before, last)),
  ];
}

const TEAM_A = { id: 'A', name: '甲组', color: '#5aa9ff' };
const TEAM_B = { id: 'B', name: '乙组', color: '#ffb454' };

// ---------------------------------------------------------------------------
// L1 首接检查点
// ---------------------------------------------------------------------------
const l1Map = [
  '...##......',
  '...##......',
  '......SS...',
  '...........',
  '...........',
  '...........',
  '..WW.......',
];

const l1Demo = [
  // 甲组：从出生点走到电池车格，沿第 3 行敷到 1 号刀闸，合闸后转向一号检查点。
  ...walkPath('A', [{ x: 1, y: 2 }, { x: 1, y: 3 }]),
  ...layPath('A', [{ x: 1, y: 3 }, { x: 2, y: 3 }, { x: 3, y: 3 }, { x: 4, y: 3 }, { x: 5, y: 3 }]),
  moveCmd('A', 'E'), // 从 (4,3) 走进刀闸格 (5,3)
  switchCmd('A', 'SW1'),
  ...layPath('A', [
    { x: 5, y: 3 }, { x: 6, y: 3 }, { x: 7, y: 3 }, { x: 8, y: 3 },
    { x: 8, y: 2 }, { x: 8, y: 1 },
  ]),
  // 乙组：上到电池车，沿第 4 行一路敷到二号检查点，最后走进检查点完成第二次确认。
  ...walkPath('B', [{ x: 1, y: 4 }, { x: 1, y: 3 }]),
  ...layPath('B', [
    { x: 1, y: 3 }, { x: 1, y: 4 }, { x: 2, y: 4 }, { x: 3, y: 4 }, { x: 4, y: 4 },
    { x: 5, y: 4 }, { x: 6, y: 4 }, { x: 7, y: 4 }, { x: 8, y: 4 }, { x: 9, y: 4 },
    { x: 10, y: 4 }, { x: 10, y: 5 },
  ]),
  moveCmd('B', 'S'),
];

const level1 = {
  id: 'L1',
  name: '首接检查点',
  tagline: '教学关 · 移动与逐段接线',
  briefing: '厂区停电，应急电池车是唯一电源。派出甲乙两组，把临时电缆逐段敷到两个检查点；'
    + '检查点需要连续 2 个回合通电才完成确认。每回合只能移动一格或改接一处。',
  hint: '电缆要一段一段敷：小队站在某段电缆的端点格才能敷设该段；敷完一段后走进下一格继续。'
    + '手动刀闸必须由站在它格子上的小队合上。',
  cols: 11,
  rows: 7,
  map: l1Map,
  battery: { capacity: 100, idleDraw: 1 },
  teams: [
    { ...TEAM_A, x: 1, y: 2 },
    { ...TEAM_B, x: 1, y: 4 },
  ],
  devices: [
    { id: 'BAT', kind: 'source', name: '应急电池车', x: 1, y: 3 },
    { id: 'SW1', kind: 'switch', name: '1号刀闸', x: 5, y: 3, closed: false },
    { id: 'CP1', kind: 'load', loadType: 'checkpoint', name: '一号检查点', x: 8, y: 1, demand: 1, need: 2, essential: true },
    { id: 'CP2', kind: 'load', loadType: 'checkpoint', name: '二号检查点', x: 10, y: 5, demand: 1, need: 2, essential: true },
    { id: 'LAMP', kind: 'load', loadType: 'lamp', name: '照明灯塔', x: 2, y: 5, demand: 2, enabled: true, essential: false },
  ],
  cables: [],
  demo: l1Demo,
};

// ---------------------------------------------------------------------------
// L2 桥架渡水
// ---------------------------------------------------------------------------
const l2Map = [
  '..S..W......',
  '.....W.....#',
  '..S..W......',
  '.....W......',
  '.....B......',
  '.....W......',
  '.....W....S.',
  '.....W......',
];

const l2Demo = [
  // 甲组：电池 -> 1号刀闸（先敷到、走进、合闸）-> 经桥架敷到 K1 ->
  // 走进 K1 敷出 -> 到 (9,4) -> 北上一号检查点 -> 走进确认。
  ...walkPath('A', [{ x: 1, y: 3 }, { x: 1, y: 4 }]),
  ...layPath('A', [{ x: 1, y: 4 }, { x: 2, y: 4 }, { x: 3, y: 4 }]),
  moveCmd('A', 'E'),
  switchCmd('A', 'SW1'),
  ...layPath('A', [{ x: 3, y: 4 }, { x: 4, y: 4 }, { x: 5, y: 4 }, { x: 6, y: 4 }, { x: 7, y: 4 }]),
  moveCmd('A', 'E'), // 走进接触器 K1 格
  ...layPath('A', [{ x: 7, y: 4 }, { x: 8, y: 4 }, { x: 9, y: 4 }]),
  moveCmd('A', 'E'), // 走进 (9,4)
  ...layPath('A', [
    { x: 9, y: 4 }, { x: 9, y: 3 }, { x: 9, y: 2 }, { x: 9, y: 1 }, { x: 10, y: 1 },
  ]),
  moveCmd('A', 'E'), // 从 (9,1) 走进一号检查点 (10,1)
  // 乙组：沿已敷好的走廊穿过桥架与 K1，南下二号检查点。
  ...walkPath('B', [{ x: 1, y: 5 }, { x: 1, y: 4 }]),
  ...walkPath('B', [
    { x: 1, y: 4 }, { x: 2, y: 4 }, { x: 3, y: 4 }, { x: 4, y: 4 }, { x: 5, y: 4 },
    { x: 6, y: 4 }, { x: 7, y: 4 }, { x: 8, y: 4 }, { x: 9, y: 4 },
  ]),
  ...layPath('B', [{ x: 9, y: 4 }, { x: 9, y: 5 }, { x: 9, y: 6 }, { x: 9, y: 7 }]),
  moveCmd('B', 'S'), // 走进二号检查点 (9,7)
];

const level2 = {
  id: 'L2',
  name: '桥架渡水',
  tagline: '地形规则 · 接触器依赖响应',
  briefing: '一道积水沟纵贯厂区，只有 (5,4) 的架空桥架能让人和电缆通过；灌木带禁止敷线。'
    + '走廊上的交流接触器 K1 是自动设备：线圈得电后同一回合内闭合触点，把电送到下游。',
  hint: '蓝色积水格人与线都不能过，绿色灌木人能走但电缆不能敷；棕色桥架是跨水唯一通道。'
    + '接触器不用手动操作——把电缆接到它的线圈侧，结算时它会按波次自动闭合。',
  cols: 12,
  rows: 8,
  map: l2Map,
  battery: { capacity: 112, idleDraw: 1 },
  teams: [
    { ...TEAM_A, x: 1, y: 3 },
    { ...TEAM_B, x: 1, y: 5 },
  ],
  devices: [
    { id: 'BAT', kind: 'source', name: '应急电池车', x: 1, y: 4 },
    { id: 'SW1', kind: 'switch', name: '1号刀闸', x: 3, y: 4, closed: false },
    { id: 'K1', kind: 'contactor', name: '交流接触器 K1', x: 7, y: 4, coilDemand: 1 },
    { id: 'CP1', kind: 'load', loadType: 'checkpoint', name: '一号检查点', x: 10, y: 1, demand: 1, need: 2, essential: true },
    { id: 'CP2', kind: 'load', loadType: 'checkpoint', name: '二号检查点', x: 9, y: 7, demand: 1, need: 2, essential: true },
    { id: 'LAMP', kind: 'load', loadType: 'lamp', name: '远处照明灯塔', x: 10, y: 7, demand: 2, enabled: true, essential: false },
  ],
  cables: [],
  demo: l2Demo,
};

// ---------------------------------------------------------------------------
// L3 舍负保检（必须断开非必要负载）
// ---------------------------------------------------------------------------
const l3Map = [
  '............',
  '.....SS.....',
  '.....SS..##.',
  '............',
  '............',
  '..........S.',
  '....WW......',
  '............',
];

const l3InitialCables = [
  [{ x: 1, y: 4 }, { x: 1, y: 3 }],
  [{ x: 1, y: 3 }, { x: 2, y: 3 }],
  [{ x: 2, y: 3 }, { x: 2, y: 2 }], // 电池 -> 照明灯塔
  [{ x: 1, y: 4 }, { x: 1, y: 5 }],
  [{ x: 1, y: 5 }, { x: 2, y: 5 }],
  [{ x: 2, y: 5 }, { x: 2, y: 6 }], // 电池 -> 排水泵
];

const l3Demo = [
  // 第一步：两组分头赶到已通电的非必要负载旁，拉开它们的开关（每步都消耗电池）。
  ...walkPath('A', [{ x: 1, y: 3 }, { x: 2, y: 3 }]),
  moveCmd('A', 'N'), // 走进照明灯塔格 (2,2)
  loadCmd('A', 'LAMP'),
  ...walkPath('B', [{ x: 1, y: 5 }, { x: 2, y: 5 }]),
  moveCmd('B', 'S'), // 走进排水泵格 (2,6)
  loadCmd('B', 'PUMP'),

  // 甲组北上回到电池侧，沿中央走廊敷到 1 号刀闸并合闸，再绕开灌木块北上一号检查点，
  // 随后东进二号检查点。
  ...walkPath('A', [{ x: 2, y: 2 }, { x: 2, y: 3 }, { x: 2, y: 4 }, { x: 1, y: 4 }]),
  ...layPath('A', [{ x: 1, y: 4 }, { x: 2, y: 4 }, { x: 3, y: 4 }, { x: 4, y: 4 }, { x: 5, y: 4 }]),
  moveCmd('A', 'E'),
  switchCmd('A', 'SW1'),
  ...layPath('A', [
    { x: 5, y: 4 }, { x: 5, y: 3 }, { x: 6, y: 3 }, { x: 7, y: 3 },
    { x: 7, y: 2 }, { x: 7, y: 1 }, { x: 8, y: 1 }, { x: 9, y: 1 },
  ]),
  ...layPath('A', [
    { x: 8, y: 1 }, { x: 8, y: 2 }, { x: 8, y: 3 }, { x: 8, y: 4 },
    { x: 9, y: 4 }, { x: 10, y: 4 },
  ]),

  // 乙组从排水泵格退回普通接线格 (2,5)（负载本身不向后桥接），
  // 绕开 (4,6)-(5,6) 积水，沿南线敷到三号检查点并完成 3 次确认。
  ...walkPath('B', [{ x: 2, y: 6 }, { x: 2, y: 5 }]),
  ...layPath('B', [
    { x: 2, y: 5 }, { x: 3, y: 5 }, { x: 3, y: 6 }, { x: 3, y: 7 },
    { x: 4, y: 7 }, { x: 5, y: 7 }, { x: 6, y: 7 }, { x: 7, y: 7 }, { x: 8, y: 7 },
  ]),
  moveCmd('B', 'E'), // 走进三号检查点 (8,7)：第 2 次确认
  moveCmd('B', 'N'), // 离开一格再结算：第 3 次确认，全部完成即胜利
];

const level3 = {
  id: 'L3',
  name: '舍负保检',
  tagline: '电池预算 · 断开非必要负载',
  briefing: '电池车电量有限，而照明灯塔（耗电 2/回合）和排水泵（耗电 2/回合）已经通过预装线路'
    + '通电。三个检查点各需连续 3 回合确认。若不先断开非必要负载，电池会在接线完成前耗尽。',
  hint: '先让两队分别走到照明灯塔和排水泵所在格，用“操作负载”把它们断开；'
    + '检查点是必保负载，不能断开。注意负载格是终端，线路不要从负载格向后延伸。',
  cols: 12,
  rows: 8,
  map: l3Map,
  battery: { capacity: 150, idleDraw: 1 },
  teams: [
    { ...TEAM_A, x: 1, y: 3 },
    { ...TEAM_B, x: 1, y: 5 },
  ],
  devices: [
    { id: 'BAT', kind: 'source', name: '应急电池车', x: 1, y: 4 },
    { id: 'LAMP', kind: 'load', loadType: 'lamp', name: '照明灯塔', x: 2, y: 2, demand: 2, enabled: true, essential: false },
    { id: 'PUMP', kind: 'load', loadType: 'pump', name: '排水泵', x: 2, y: 6, demand: 2, enabled: true, essential: false },
    { id: 'SW1', kind: 'switch', name: '中央刀闸', x: 5, y: 4, closed: false },
    { id: 'CP1', kind: 'load', loadType: 'checkpoint', name: '北检查点', x: 9, y: 1, demand: 1, need: 3, essential: true },
    { id: 'CP2', kind: 'load', loadType: 'checkpoint', name: '东检查点', x: 10, y: 4, demand: 1, need: 3, essential: true },
    { id: 'CP3', kind: 'load', loadType: 'checkpoint', name: '南检查点', x: 8, y: 7, demand: 1, need: 3, essential: true },
  ],
  cables: l3InitialCables,
  demo: l3Demo,
};

// ---------------------------------------------------------------------------
// L4 环路迷局
// ---------------------------------------------------------------------------
const l4Map = [
  '....#...W...',
  '....#...W...',
  '....#...W...',
  '........W...',
  '........B...',
  '....#...W...',
  '....#...W...',
  '....#...W...',
];

// 左上角一段预制环路：只在环内互连，没有任何边接到电池，属于孤立环路。
const l4LoopCables = [
  [{ x: 2, y: 1 }, { x: 3, y: 1 }],
  [{ x: 3, y: 1 }, { x: 3, y: 2 }],
  [{ x: 3, y: 2 }, { x: 2, y: 2 }],
  [{ x: 2, y: 2 }, { x: 2, y: 1 }],
];

const l4Demo = [
  // 甲组打通主走廊：电池 -> SW1 -> K1 -> K2（敷设 K1-K2 那段的同一结算里，
  // K1、K2 按依赖波次依次闭合）-> 桥架过水道 -> 北上一号检查点。
  ...walkPath('A', [{ x: 1, y: 3 }, { x: 1, y: 4 }]),
  ...layPath('A', [{ x: 1, y: 4 }, { x: 2, y: 4 }, { x: 3, y: 4 }]),
  moveCmd('A', 'E'),
  switchCmd('A', 'SW1'),
  ...layPath('A', [{ x: 3, y: 4 }, { x: 4, y: 4 }, { x: 5, y: 4 }, { x: 6, y: 4 }]),
  moveCmd('A', 'E'), // 走进 K1 (6,4)
  ...layPath('A', [{ x: 6, y: 4 }, { x: 7, y: 4 }]), // K1-K2
  moveCmd('A', 'E'), // 走进 K2 (7,4)
  ...layPath('A', [{ x: 7, y: 4 }, { x: 8, y: 4 }, { x: 9, y: 4 }]),
  moveCmd('A', 'E'), // 走进 (9,4)
  ...layPath('A', [{ x: 9, y: 4 }, { x: 9, y: 3 }, { x: 9, y: 2 }, { x: 9, y: 1 }, { x: 10, y: 1 }]),
  moveCmd('A', 'E'), // 走进一号检查点 (10,1)
  // 乙组沿走廊南下二号检查点。
  ...walkPath('B', [{ x: 1, y: 5 }, { x: 1, y: 4 }]),
  ...walkPath('B', [
    { x: 1, y: 4 }, { x: 2, y: 4 }, { x: 3, y: 4 }, { x: 4, y: 4 }, { x: 5, y: 4 },
    { x: 6, y: 4 }, { x: 7, y: 4 }, { x: 8, y: 4 }, { x: 9, y: 4 },
  ]),
  ...layPath('B', [{ x: 9, y: 4 }, { x: 9, y: 5 }, { x: 9, y: 6 }, { x: 9, y: 7 }, { x: 10, y: 7 }]),
  moveCmd('B', 'E'), // 走进二号检查点 (10,7)
];

const level4 = {
  id: 'L4',
  name: '环路迷局',
  tagline: '综合关 · 依赖链与孤立环路',
  briefing: '围墙把厂区切成三段，东侧积水沟只在 (8,4) 有桥架。主走廊上 K1、K2 两台接触器首尾'
    + '相接，必须依次得电。左上角有一段已经围成环的预制线路和监控屏——它没有接到电池，'
    + '成环也不会凭空产生电。',
  hint: '先闭合中央刀闸，再逐段把电缆接到 K1、K2 的线圈侧；观察结算日志里的“响应波”。'
    + '左上环路与电池之间没有任何电缆相连，去接它只会浪费回合。',
  cols: 12,
  rows: 8,
  map: l4Map,
  battery: { capacity: 150, idleDraw: 1 },
  teams: [
    { ...TEAM_A, x: 1, y: 3 },
    { ...TEAM_B, x: 1, y: 5 },
  ],
  devices: [
    { id: 'BAT', kind: 'source', name: '应急电池车', x: 1, y: 4 },
    { id: 'SW1', kind: 'switch', name: '中央刀闸', x: 3, y: 4, closed: false },
    { id: 'K1', kind: 'contactor', name: '接触器 K1', x: 6, y: 4, coilDemand: 1 },
    { id: 'K2', kind: 'contactor', name: '接触器 K2', x: 7, y: 4, coilDemand: 1 },
    { id: 'CP1', kind: 'load', loadType: 'checkpoint', name: '北检查点', x: 10, y: 1, demand: 1, need: 2, essential: true },
    { id: 'CP2', kind: 'load', loadType: 'checkpoint', name: '南检查点', x: 10, y: 7, demand: 1, need: 2, essential: true },
    { id: 'MON', kind: 'load', loadType: 'monitor', name: '环路监控屏', x: 2, y: 1, demand: 1, enabled: true, essential: false },
  ],
  cables: l4LoopCables,
  demo: l4Demo,
};

export const LEVELS = Object.freeze([level1, level2, level3, level4]);

export function getLevel(id) {
  return LEVELS.find((level) => level.id === id) ?? null;
}
