// Level and scenario data for Hive Haul.
//
// These are raw definitions; engine.normalizeLevel() derives each beam's
// direction and length from its cell list plus its nose cell, and validates
// every start position. Keeping the data geometric makes mirror/rotation
// variants easy to generate for the six-direction symmetry tests.
//
// The campaign has two levels. The pivot scenario is a focused setup for the
// endpoint-turn requirement; conveyor behaviour is exercised by rule-level
// tests with purpose-built boards rather than by a full extra campaign level.

export const LEVELS = [
  {
    id: 'line-assembly',
    name: '第一工位 · 直线装配',
    subtitle: '两人各扶一端，把三节长件抬进黄色底座；杆身和箭头都要对正。',
    hint: '方向键或 ZCQDE 平移，Q/E 绕前端转，A/D 绕后端转；U 撤销，R 重开。',
    radius: 4,
    blocked: [
      [-3, -2], [2, -2], [-1, -3], [3, -3], [0, 3], [-2, 2], [2, 3],
    ],
    workers: [
      { name: '阿蕈', cell: [1, 0], grip: 'head' },
      { name: '小蜜', cell: [-3, 0], grip: 'tail' },
    ],
    beam: {
      cells: [[0, 0], [-1, 0], [-2, 0]],
      nose: [0, 0],
    },
    target: {
      cells: [[2, 1], [1, 1], [0, 1]],
      nose: [2, 1],
    },
    solution: [
      { type: 'translate', dir: 0 },
      { type: 'translate', dir: 0 },
      { type: 'translate', dir: 1 },
    ],
  },
  {
    id: 'endpoint-turn',
    name: '第二工位 · 绕端归位',
    subtitle: '底座斜插在长件侧边：必须先平移到位，再绕前/后端转 120°。',
    hint: '绕端点转 120° 会扫出整片扇形；障碍挡在扫掠路径上就转不过去。',
    radius: 4,
    blocked: [
      [-3, -1], [2, -2], [-2, 3], [3, 3], [0, -4], [4, -1],
    ],
    workers: [
      { name: '阿蕈', cell: [1, 0], grip: 'head' },
      { name: '小蜜', cell: [-3, 0], grip: 'tail' },
    ],
    beam: {
      cells: [[0, 0], [-1, 0], [-2, 0]],
      nose: [0, 0],
    },
    target: {
      cells: [[0, 2], [1, 1], [2, 0]],
      nose: [0, 2],
    },
    solution: [
      { type: 'translate', dir: 1 },
      { type: 'rotate', end: 'head', turns: 2 },
      { type: 'translate', dir: 1 },
    ],
  },
];

// Same footprint, reversed nose: translation alone can never win, so at least
// one endpoint pivot is mandatory.
export const PIVOT_SCENARIO = {
  id: 'pivot-reversal',
  name: '专项 · 原地调头',
  subtitle: '底座占着同一排格子，但箭头要反过来——平移永远到不了。',
  hint: '绕端点转 180° 会改变位置；先转到朝向正确，再平移归位。',
  radius: 4,
  blocked: [
    [0, -3], [2, -2], [-3, 2], [2, 2], [-1, 3], [3, -3],
  ],
  workers: [
    { name: '阿蕈', cell: [1, 0], grip: 'head' },
    { name: '小蜜', cell: [-3, 0], grip: 'tail' },
  ],
  beam: {
    cells: [[0, 0], [-1, 0], [-2, 0]],
    nose: [0, 0],
  },
  target: {
    cells: [[-2, 0], [-1, 0], [0, 0]],
    nose: [-2, 0],
  },
  solution: [
    { type: 'translate', dir: 3 },
    { type: 'rotate', end: 'head', turns: 2 },
    { type: 'rotate', end: 'head', turns: 1 },
    { type: 'translate', dir: 3 },
  ],
};

export const CAMPAIGN = [...LEVELS];

// A demo-only conveyor bench. The beam starts with its head half on an
// east-running belt. One carry triggers the belt, which is enough to reach the
// pad in two steps, so the demo shows the whole-action push without needing a
// third campaign level.
export const CONVEYOR_DEMO = {
  id: 'conveyor-bench',
  name: '试验段 · 单向传送',
  subtitle: '长件只有前半截压在传送带上；一次搬运会触发整根长件再前进一格。',
  hint: '传送带推动与搬运是同一个动作：要么整步成立，要么整步撤销。',
  radius: 5,
  blocked: [
    [-2, 2], [1, 2], [3, -2], [-3, -1], [0, 3], [-1, -3],
  ],
  conveyor: {
    cells: [[0, 0], [1, 0]],
    dir: 0,
    push: 1,
  },
  workers: [
    { name: '阿蕈', cell: [1, 0], grip: 'head' },
    { name: '小蜜', cell: [-3, 0], grip: 'tail' },
  ],
  beam: {
    cells: [[0, 0], [-1, 0], [-2, 0]],
    nose: [0, 0],
  },
  target: {
    cells: [[4, 0], [3, 0], [2, 0]],
    nose: [4, 0],
  },
  solution: [
    { type: 'translate', dir: 0 },
    { type: 'translate', dir: 0 },
  ],
};

export const SCENARIOS = [...LEVELS, PIVOT_SCENARIO, CONVEYOR_DEMO];
