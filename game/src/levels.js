// 测试关卡集合。坐标为逻辑网格坐标，渲染层按格换算像素。
// 每关都可由纯引擎直接求解/回放，不依赖画面。

// 关卡 1：单线 + 红灯。车必须等信号开放才能继续，覆盖“可继续等待”。
export const signalLevel = {
  id: 'signal-station',
  name: '信号机与巡检点',
  nodes: [
    { id: 'a1', x: 0, y: 0 },
    { id: 'a2', x: 1, y: 0 },
    { id: 'a3', x: 2, y: 0, station: 'S1' },
    { id: 'a4', x: 3, y: 0 },
    { id: 'a5', x: 4, y: 0, station: 'S2' },
  ],
  edges: [
    { a: 'a1', b: 'a2' },
    { a: 'a2', b: 'a3' },
    { a: 'a3', b: 'a4' },
    { a: 'a4', b: 'a5' },
  ],
  switches: [],
  signals: [
    { id: 'sig-a2', a: 'a2', b: 'a3', toward: 'a3', initial: 'red' },
  ],
  vehicles: [
    { id: 'car-A', color: '#e8a33d', cells: ['a1'], from: null, stations: ['S1', 'S2'] },
  ],
};

// 关卡 2：会车让行。两台车在单线对向接近，靠侧线与两个岔道完成会车。
// 主线 n2-n3-n4，侧线 n2-s-n4；west 先在 n3 完成清单后停车，
// east 经侧线绕过 n3，再由 n4 折返，全程靠扳岔道与信号灯调度。
export const passingLevel = {
  id: 'passing-loop',
  name: '会车让行',
  nodes: [
    { id: 'n1', x: 0, y: 0 },
    { id: 'n2', x: 1, y: 0 },
    { id: 'n3', x: 2, y: 0, station: 'M' },
    { id: 'n4', x: 3, y: 0 },
    { id: 'n5', x: 4, y: 0, station: 'E' },
    { id: 's', x: 2, y: 1, station: 'S' },
  ],
  edges: [
    { a: 'n1', b: 'n2' },
    { a: 'n2', b: 'n3' },
    { a: 'n3', b: 'n4' },
    { a: 'n4', b: 'n5' },
    { a: 'n2', b: 's' },
    { a: 's', b: 'n4' },
  ],
  switches: [
    { id: 'n2', facing: 'n1', initial: 'n3' },
    { id: 'n4', facing: 'n5', initial: 'n3' },
  ],
  signals: [
    { id: 'sig-east', a: 'n1', b: 'n2', toward: 'n2', initial: 'red' }, // 只拦往东的 east
  ],
  vehicles: [
    // east 巡检侧线 S 后到东端 E；west 巡检主线 M。两车路线在 n2/n4 交汇，需要让行。
    { id: 'east', color: '#e8a33d', cells: ['n1'], from: null, stations: ['S', 'E'] },
    { id: 'west', color: '#5fb0e8', cells: ['n5'], from: null, stations: ['M'] },
  ],
};

// 关卡 3：车尾仍占路。检测车为两节，车头离开岔尖后车尾仍占着岔道，
// 此时扳岔道必须被拒绝；车尾脱身后才允许操作。
export const tailLevel = {
  id: 'tail-occupancy',
  name: '车尾仍占路',
  nodes: [
    { id: 't1', x: 0, y: 0 },
    { id: 'sw', x: 1, y: 0 },
    { id: 't3', x: 2, y: 0 },
    { id: 't4', x: 3, y: 0, station: 'T' },
    { id: 'b', x: 1, y: 1 },
    { id: 'b2', x: 2, y: 1 },
  ],
  edges: [
    { a: 't1', b: 'sw' },
    { a: 'sw', b: 't3' },
    { a: 't3', b: 't4' },
    { a: 'sw', b: 'b' },
    { a: 'b', b: 'b2' },
  ],
  switches: [
    { id: 'sw', facing: 't1', initial: 't3' },
  ],
  signals: [],
  vehicles: [
    { id: 'long', color: '#7fd08a', cells: ['sw', 't1'], stations: ['T'] },
  ],
};

// 关卡 4：不可开的冲突动作。单线对向两台车，中间一架信号机。
// 若把信号放绿，两车会在同一回合对向换格；联锁判定拦截，保持红灯则可区分堵死/等待。
export const deadlockLevel = {
  id: 'head-on-signal',
  name: '对向冲突与红灯',
  nodes: [
    { id: 'd1', x: 0, y: 0 },
    { id: 'd2', x: 1, y: 0, station: 'D' },
    { id: 'd3', x: 2, y: 0 },
    { id: 'd4', x: 3, y: 0, station: 'E' },
  ],
  edges: [
    { a: 'd1', b: 'd2' },
    { a: 'd2', b: 'd3' },
    { a: 'd3', b: 'd4' },
  ],
  switches: [],
  signals: [
    { id: 'sig-east', a: 'd1', b: 'd2', toward: 'd2', initial: 'red' }, // 只拦往东驶入 d2 的 car-R
    { id: 'sig-west-start', a: 'd3', b: 'd4', toward: 'd3', initial: 'red' }, // 只拦往西驶入 d3 的 car-L
    { id: 'sig-west', a: 'd2', b: 'd3', toward: 'd2', initial: 'red' }, // 会车区入口，只拦往西的 car-L
  ],
  vehicles: [
    { id: 'car-R', color: '#e8a33d', cells: ['d1'], from: null, stations: ['D', 'E'] },
    { id: 'car-L', color: '#5fb0e8', cells: ['d4'], from: null, stations: ['E', 'D'] },
  ],
};

export const levels = [signalLevel, passingLevel, tailLevel, deadlockLevel];
