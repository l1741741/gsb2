/**
 * 两张本地关卡定义 + 内置确定性通关方案。
 *
 * 关卡 1「交接中继」：长箱在 1 号轨（上轨）起步，目标坑在 2 号轨（下轨），
 * 两台吊车分处两侧；不经过 x=6 的交接工位把箱子交给 2 号机，长箱永远
 * 无法离开上轨行 —— 因此本关必须使用 handover。
 *
 * 关卡 2「双机大件」：1×3 大型构件横跨两条轨道，两端分别挂在 A/B 吊钩上；
 * 单机对耦合大件的任何移动/升降指令都会被规则拒绝，只有 syncMove 等
 * 双机同步指令能搬运 —— 因此本关必须使用 syncMove。
 *
 * 通关动作序列是手工按离散规则推导的，tests/levels.test.ts 会逐条执行验证，
 * 同时作为 UI「通关回放」与确定性回放的内置日志。
 */
import type { Action, LevelDef } from './types.ts';

export const LEVEL_1: LevelDef = {
  id: 'l1-handover',
  name: '关卡一 · 交接中继',
  tagline: '两轨之间，一箱难求：在交接工位完成接力',
  brief:
    '1 号机（蓝）在上轨，2 号机（橙）在下轨。小箱要放回左上角小坑；2×1 长箱从上轨的堆场出发，' +
    '目标坑却在下轨右侧。长箱只能由所在轨道的吊车挂钩，必须运到 x=6 交接工位、双机对位且吊钩等高后交接给 2 号机。' +
    '沿途同高度的路障箱会挡住去路——把箱子升高一层即可从上方越过。',
  cols: 12,
  rows: 7,
  railA: 1,
  railB: 5,
  handovers: [{ id: 'H1', x: 6, label: '交接工位' }],
  pits: [
    { id: 'pit-small', label: '小箱坑', x: 0, y: 1, w: 1, d: 1, target: 'pebble' },
    { id: 'pit-relay', label: '长箱坑', x: 8, y: 5, w: 2, d: 1, target: 'relay' },
  ],
  boxes: [
    {
      id: 'pebble',
      label: '小箱',
      w: 1,
      d: 1,
      h: 1,
      x: 1,
      y: 1,
      z: 0,
      color: '#34d399',
      target: 'pit-small',
      note: '1×1，1 号机脚边',
    },
    {
      id: 'relay',
      label: '交接长箱',
      w: 2,
      d: 1,
      h: 1,
      x: 2,
      y: 1,
      z: 0,
      color: '#22d3ee',
      target: 'pit-relay',
      note: '2×1，必须交接给 2 号机',
    },
    { id: 'blocker-a', label: '路障箱', w: 1, d: 1, h: 1, x: 4, y: 1, z: 0, color: '#7c8aa0', note: '同高度会挡路' },
    { id: 'blocker-b', label: '路障箱', w: 1, d: 1, h: 1, x: 7, y: 5, z: 0, color: '#7c8aa0', note: '2 号轨沿线' },
  ],
  cranes: { A: { x: 1, lift: 2 }, B: { x: 10, lift: 2 } },
  tips: [
    '每一步只执行一条指令；失败的指令会给出冲突原因，且不消耗步数。',
    '挂钩要求吊钩格在箱子占地内、且吊钩高度等于箱顶高程（箱底 z + 箱高 h）。',
    '箱子移动时与其他箱子按 3D 层叠判定：竖直层不相交就能从上方越过。',
    '落放时每个足迹格都必须在同一高程有承托（地面 z=0 / 坑底 z=-1 / 下方箱顶），否则判定半箱悬空。',
    '两台吊车在轨道轴上保持 A 不越过 B；同列对齐允许，这正是交接与双机作业的对位方式。',
  ],
};

export const LEVEL_2: LevelDef = {
  id: 'l2-sync-heavy',
  name: '关卡二 · 双机大件',
  tagline: '1×3 大型构件横跨双轨：两端同步，缺一不可',
  brief:
    '金色大件（1×3）横跨上下两条轨道，北端挂在 1 号机、南端挂在 2 号机。' +
    '单件挂钩只是“挂住一端”，不能起吊；两端都挂钩后进入双机耦合，' +
    '此时任何单机移动/升降都会被拒绝——必须用双机同步移动把构件送到 x=9 的长坑，' +
    '同步降入坑底后同步落放。途中 x=6 中排有一个低箱，保持升高一层即可越过。',
  cols: 12,
  rows: 7,
  railA: 2,
  railB: 4,
  handovers: [],
  pits: [{ id: 'pit-beam', label: '大件长坑', x: 9, y: 2, w: 1, d: 3, target: 'beam' }],
  boxes: [
    {
      id: 'beam',
      label: '双机大件',
      w: 1,
      d: 3,
      h: 1,
      x: 3,
      y: 2,
      z: 0,
      color: '#f59e0b',
      target: 'pit-beam',
      heavy: true,
      mounts: [
        { crane: 'A', ox: 0, oy: 0 },
        { crane: 'B', ox: 0, oy: 2 },
      ],
      note: '1×3，双机共同托举',
    },
    { id: 'crate', label: '低箱', w: 1, d: 1, h: 1, x: 6, y: 3, z: 0, color: '#7c8aa0', note: '位于大件跨度中间' },
  ],
  cranes: { A: { x: 3, lift: 2 }, B: { x: 3, lift: 2 } },
  tips: [
    '大件两端的挂钩点分别在两条轨道上；两台吊车都要先降到箱顶高度（lift=1）再挂钩。',
    '仅一端挂钩时，单机升降/移动会被拒绝（不能把一端吊在空中）。',
    '双机耦合后只能使用「同步移动 / 同步升 / 同步降 / 同步落放」，两台吊车始终同列、等高。',
    '大件 1×3 的三个格子必须全部落入长坑并降到坑底 z=-1，同步落放才会通过承托检查。',
  ],
};

export const LEVELS: readonly LevelDef[] = [LEVEL_1, LEVEL_2];

export function getLevel(id: string): LevelDef {
  const level = LEVELS.find((l) => l.id === id);
  if (!level) throw new Error(`未知关卡: ${id}`);
  return level;
}

/**
 * 关卡一内置通关方案（24 步）。顺序刻意安排为先送小箱、再运长箱并交接。
 */
export const L1_SOLUTION: Action[] = [
  // —— 小箱：A 降钩、挂钩、移到 x=0 小坑上方、降入、落放 ——
  { kind: 'lower', crane: 'A' }, // 1  lift 2→1，对齐小箱箱顶
  { kind: 'grab', crane: 'A' }, // 2  抓住 pebble(1,1)
  { kind: 'move', crane: 'A', dx: -1 }, // 3  移到 x=0，小箱正对 pit-small
  { kind: 'lower', crane: 'A' }, // 4  lift 1→0，小箱底面到坑底 z=-1
  { kind: 'release', crane: 'A' }, // 5  落放，小箱入坑
  // —— 长箱：升钩、对位、挂钩、升高越过路障 ——
  { kind: 'raise', crane: 'A' }, // 6  lift 0→1
  { kind: 'move', crane: 'A', dx: 1 }, // 7  A x0→1
  { kind: 'move', crane: 'A', dx: 1 }, // 8  A x1→2，钩到 relay 起点
  { kind: 'grab', crane: 'A' }, // 9  抓住 relay(2,1,2×1)
  { kind: 'raise', crane: 'A' }, // 10 lift 1→2，长箱升到 z=1 越过 blocker-a
  // —— A 沿上轨运到交接工位 x=6 ——
  { kind: 'move', crane: 'A', dx: 1 }, // 11 箱到 x=3（掠过 blocker-a 上空）
  { kind: 'move', crane: 'A', dx: 1 }, // 12 箱到 x=4（与路障同列但高层）
  { kind: 'move', crane: 'A', dx: 1 }, // 13 箱到 x=5
  { kind: 'move', crane: 'A', dx: 1 }, // 14 A 到达交接列 x=6
  // —— B 从 x=10 沿下轨开到交接列 x=6 ——
  { kind: 'move', crane: 'B', dx: -1 }, // 15 B 10→9
  { kind: 'move', crane: 'B', dx: -1 }, // 16 B 9→8
  { kind: 'move', crane: 'B', dx: -1 }, // 17 B 8→7（经过 blocker-b 上方轨道）
  { kind: 'move', crane: 'B', dx: -1 }, // 18 B 7→6，双机同列对位
  // —— 交接 ——
  { kind: 'handover', from: 'A', to: 'B' }, // 19 长箱转交 B，行从 railA 换到 railB
  // —— B 运到长坑 x=8 并落放 ——
  { kind: 'move', crane: 'B', dx: 1 }, // 20 箱到 x=7（从 blocker-b 上空越过）
  { kind: 'move', crane: 'B', dx: 1 }, // 21 箱到 x=8，正对 pit-relay(8..9)
  { kind: 'lower', crane: 'B' }, // 22 lift 2→1，箱底 z=0
  { kind: 'lower', crane: 'B' }, // 23 lift 1→0，箱底到坑底 z=-1
  { kind: 'release', crane: 'B' }, // 24 长箱落坑，关卡一完成
];

/**
 * 关卡二内置通关方案（14 步）：双机各自降钩 → 两端挂钩 → 同步起吊/平移/降放。
 */
export const L2_SOLUTION: Action[] = [
  { kind: 'lower', crane: 'A' }, // 1  A lift 2→1，对齐大件北端箱顶
  { kind: 'lower', crane: 'B' }, // 2  B lift 2→1，对齐大件南端箱顶
  { kind: 'grab', crane: 'A' }, // 3  A 挂住 beam 北端（单件端挂钩，尚不起吊）
  { kind: 'grab', crane: 'B' }, // 4  B 挂住 beam 南端 → 双机耦合
  { kind: 'syncRaise' }, // 5  同步升高，大件底面 z=1，离开地面
  { kind: 'syncMove', dx: 1 }, // 6  beam x3→4
  { kind: 'syncMove', dx: 1 }, // 7  x4→5
  { kind: 'syncMove', dx: 1 }, // 8  x5→6：从低箱 crate 正上方越过（层不相交）
  { kind: 'syncMove', dx: 1 }, // 9  x6→7
  { kind: 'syncMove', dx: 1 }, // 10 x7→8
  { kind: 'syncMove', dx: 1 }, // 11 x8→9，三个格全部对准 pit-beam
  { kind: 'syncLower' }, // 12  箱底 z=1→0（坑口标高）
  { kind: 'syncLower' }, // 13  箱底 z=0→-1（坑底）
  { kind: 'syncRelease' }, // 14  承托检查通过，同步落放，关卡二完成
];

export const CANONICAL_SOLUTIONS: Record<string, Action[]> = {
  [LEVEL_1.id]: L1_SOLUTION,
  [LEVEL_2.id]: L2_SOLUTION,
};
