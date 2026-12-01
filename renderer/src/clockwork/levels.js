// Original levels for the clocktower mechanism puzzle.
//
// Each level is plain data. The shipped solution in SOLUTIONS reaches the
// exact target on both dials at the same crank step; the test suite verifies
// this rather than trusting the comment.
//
// Shaft coordinates are plate positions for the renderer; they have no effect
// on the mechanism.

export const LEVELS = [
  {
    id: 'warden-tower',
    title: '哨塔的钟',
    subtitle: '两条独立支路',
    order: 1,
    brief:
      '曲柄同时啮合西轴与东轴。为两根轴各选一枚齿轮，让两只表盘在三圈内同时到达刻度。'
      + '空着的支路不会转动。',
    lesson: '方向随啮合次数翻转；齿比 = 主动齿数 / 从动齿数。',
    shafts: [
      { id: 'crank', label: '曲柄轴', x: 170, y: 330 },
      { id: 'west', label: '西轴', x: 490, y: 250 },
      { id: 'east', label: '东轴', x: 490, y: 520 },
    ],
    mounts: [
      { id: 'crank-cog', shaft: 'crank', fixedTeeth: 24, label: '曲柄轮' },
      { id: 'west-in', shaft: 'west', short: '轮位', label: '西轴轮位' },
      { id: 'east-in', shaft: 'east', short: '轮位', label: '东轴轮位' },
    ],
    meshes: [
      { id: 'mesh-west', a: 'crank-cog', b: 'west-in' },
      { id: 'mesh-east', a: 'crank-cog', b: 'east-in' },
    ],
    cogs: [
      { id: 'cog-16', teeth: 16 },
      { id: 'cog-24', teeth: 24 },
      { id: 'cog-30', teeth: 30 },
      { id: 'cog-32', teeth: 32 },
    ],
    crank: { shaft: 'crank', mount: 'crank-cog' },
    dials: [
      { id: 'dial-west', shaft: 'west', label: '西表盘', period: 8, start: 0, target: 4, sense: 1 },
      { id: 'dial-east', shaft: 'east', label: '东表盘', period: 12, start: 0, target: 9, sense: 1 },
    ],
    hints: [
      '西轴用 16 齿：曲柄一圈让西盘走 -12 格，三圈 -36 ≡ 4。',
      '东轴用 32 齿：曲柄一圈让东盘走 -9 格，三圈 -27 ≡ 9。',
      '只装一侧时，另一只表盘保持不动（未驱动）；两枚齿轮都要用上。',
    ],
  },
  {
    id: 'mint-of-bells',
    title: '铸钟坊的闭环',
    subtitle: '一条必须自洽的环形支路',
    order: 2,
    brief:
      '西轴与东轴之间除了主链，还有一条环形支路。环形支路可以完全空置；'
      + '一旦两侧都装上齿轮，闭环里的齿比必须与主链一致，否则整组锁死，曲柄无法转动。',
    lesson: '闭合传动环的每段比值相乘必须回到 1；否则机构自锁。',
    shafts: [
      { id: 'crank', label: '曲柄轴', x: 160, y: 330 },
      { id: 'west', label: '西轴', x: 470, y: 250 },
      { id: 'east', label: '东轴', x: 470, y: 520 },
    ],
    mounts: [
      { id: 'crank-cog', shaft: 'crank', fixedTeeth: 24, label: '曲柄轮' },
      { id: 'west-in', shaft: 'west', short: '主链', label: '西轴主链轮位' },
      { id: 'west-loop', shaft: 'west', short: '环', label: '西轴环轮位' },
      { id: 'east-in', shaft: 'east', short: '主链', label: '东轴主链轮位' },
      { id: 'east-loop', shaft: 'east', short: '环', label: '东轴环轮位' },
    ],
    meshes: [
      { id: 'mesh-crank-west', a: 'crank-cog', b: 'west-in' },
      { id: 'mesh-main', a: 'west-in', b: 'east-in' },
      { id: 'mesh-loop', a: 'west-loop', b: 'east-loop' },
    ],
    cogs: [
      { id: 'cog-16', teeth: 16 },
      { id: 'cog-24', teeth: 24 },
      { id: 'cog-32', teeth: 32 },
      { id: 'cog-48', teeth: 48 },
    ],
    crank: { shaft: 'crank', mount: 'crank-cog' },
    dials: [
      { id: 'dial-west', shaft: 'west', label: '西表盘', period: 8, start: 0, target: 4, sense: 1 },
      { id: 'dial-east', shaft: 'east', label: '东表盘', period: 12, start: 0, target: 3, sense: 1 },
    ],
    hints: [
      '主链 16:32 与闭环 24:48 给出同一条传动关系（西→东都是 1/2），因此闭环自洽。',
      '若主链改成 16:24（2/3），闭环却用 48:32（3/2），同一对轴出现两个互相矛盾的比值 —— 曲柄立刻卡死，表盘也不再可用。',
      '也可以把闭环两枚齿轮都空置，只用主链传动。',
    ],
  },
  {
    id: 'two-bell-drive',
    title: '双钟联动',
    subtitle: '从曲柄分出的两条支路',
    order: 3,
    brief:
      '曲柄分两路：一路直达西轴，一路经过中间轴再带动东轴。'
      + '找出四个轮位上的齿数，让两只表盘在三圈内同时到点。',
    lesson: '串联支路的齿比逐段相乘；方向由每段外啮合次数的奇偶决定。',
    shafts: [
      { id: 'crank', label: '曲柄轴', x: 140, y: 360 },
      { id: 'west', label: '西轴', x: 400, y: 300 },
      { id: 'mid', label: '中间轴', x: 600, y: 470 },
      { id: 'east', label: '东轴', x: 840, y: 340 },
    ],
    mounts: [
      { id: 'crank-cog', shaft: 'crank', fixedTeeth: 24, label: '曲柄轮' },
      { id: 'west-in', shaft: 'west', short: '轮位', label: '西轴轮位' },
      { id: 'mid-in', shaft: 'mid', short: '入轮', label: '中间轴入轮位' },
      { id: 'mid-out', shaft: 'mid', short: '出轮', label: '中间轴出轮位' },
      { id: 'east-in', shaft: 'east', short: '轮位', label: '东轴轮位' },
    ],
    meshes: [
      { id: 'mesh-crank-west', a: 'crank-cog', b: 'west-in' },
      { id: 'mesh-crank-mid', a: 'crank-cog', b: 'mid-in' },
      { id: 'mesh-mid-east', a: 'mid-out', b: 'east-in' },
    ],
    cogs: [
      { id: 'cog-18', teeth: 18 },
      { id: 'cog-24', teeth: 24 },
      { id: 'cog-30', teeth: 30 },
      { id: 'cog-36', teeth: 36 },
      { id: 'cog-48', teeth: 48 },
    ],
    crank: { shaft: 'crank', mount: 'crank-cog' },
    dials: [
      { id: 'dial-west', shaft: 'west', label: '西表盘', period: 8, start: 0, target: 4, sense: 1 },
      { id: 'dial-east', shaft: 'east', label: '东表盘', period: 12, start: 0, target: 8, sense: 1 },
    ],
    hints: [
      '西轴 48 齿：每圈 -4 格，三圈 -12 ≡ 4。',
      '中间轴 18 齿、出轮 24 齿、东轴 36 齿：24/18 × 24/36 = 8/9 圈/圈，三圈走 32 格 ≡ 8。',
    ],
  },
];

export function getLevel(id) {
  return LEVELS.find((level) => level.id === id) ?? null;
}

// Verified solutions. Each crank action uses small integer turns so the demo
// steps them one detent at a time.
export const SOLUTIONS = {
  'warden-tower': [
    { type: 'place', cogId: 'cog-16', mountId: 'west-in' },
    { type: 'place', cogId: 'cog-32', mountId: 'east-in' },
    { type: 'crank', turns: 3 },
  ],
  'mint-of-bells': [
    { type: 'place', cogId: 'cog-16', mountId: 'west-in' },
    { type: 'place', cogId: 'cog-32', mountId: 'east-in' },
    { type: 'place', cogId: 'cog-24', mountId: 'west-loop' },
    { type: 'place', cogId: 'cog-48', mountId: 'east-loop' },
    { type: 'crank', turns: 3 },
  ],
  'two-bell-drive': [
    { type: 'place', cogId: 'cog-48', mountId: 'west-in' },
    { type: 'place', cogId: 'cog-18', mountId: 'mid-in' },
    { type: 'place', cogId: 'cog-24', mountId: 'mid-out' },
    { type: 'place', cogId: 'cog-36', mountId: 'east-in' },
    { type: 'crank', turns: 3 },
  ],
};

// An intentionally contradictory pairing for the loop level: the main chain
// ratio (16:24 = 2/3) disagrees with the loop ratio (48:32 = 3/2), so the
// crank must jam. All four cogs are distinct.
export const CONTRADICTION = {
  'mint-of-bells': [
    { type: 'place', cogId: 'cog-16', mountId: 'west-in' },
    { type: 'place', cogId: 'cog-24', mountId: 'east-in' },
    { type: 'place', cogId: 'cog-48', mountId: 'west-loop' },
    { type: 'place', cogId: 'cog-32', mountId: 'east-loop' },
  ],
};
