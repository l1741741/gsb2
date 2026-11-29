// 三张原创关卡。坐标原点为左上角，x 向右、y 向下。
//
// 关卡 1「首次送电」：发电机教学关，学习移动、改接、墙体/积水限制与固定线缆。
// 关卡 2「限时断电」：单电池限电，孤立环路演示，不切断照明会耗尽电量；水泵排干后才能布线。
// 关卡 3「双队协同」：双电池、中继依赖、临时卸载与重连，两支小队需分工协作。

import { DEVICE, SOURCE, edgeKey } from './model.js';

const E = (ax, ay, bx, by) => edgeKey({ x: ax, y: ay }, { x: bx, y: by });

export const LEVEL_1 = {
  id: 'first-light',
  name: '首次送电',
  brief: '发电机已就位。沿西侧走廊把线缆接到检查点；墙体和积水不能直接走线。',
  tiles: [
    '#######',
    '#.....#',
    '#.###.#',
    '#.~#..#',
    '#######',
  ],
  sources: [
    { id: 'gen-a', kind: SOURCE.GENERATOR, x: 1, y: 1 },
  ],
  devices: [
    { id: 'cp-a', kind: DEVICE.CHECKPOINT, x: 5, y: 3, load: 2 },
    { id: 'lamp-a', kind: DEVICE.LIGHT, x: 5, y: 1, load: 1 },
  ],
  squads: [
    { id: 'alpha', x: 2, y: 1 },
    { id: 'bravo', x: 5, y: 2 },
  ],
  // 发电机到照明的既有线缆，固定不可拆。
  fixedWires: [E(1, 1, 2, 1), E(2, 1, 3, 1), E(3, 1, 4, 1), E(4, 1, 5, 1)],
  wires: [],
};

export const LEVEL_2 = {
  id: 'load-shedding',
  name: '限时断电',
  brief: '电池只能维持有限回合。先切断非必要照明，再启泵排水、把电送到检查点；右上方闭合环路没有电源，不会自己来电。',
  tiles: [
    '......',
    '.#....',
    '.#....',
    '..~...',
    '.#....',
    '.#....',
  ],
  sources: [
    { id: 'bat-a', kind: SOURCE.BATTERY, x: 0, y: 0, charge: 16 },
  ],
  devices: [
    { id: 'cp-b', kind: DEVICE.CHECKPOINT, x: 4, y: 3, load: 2 },
    { id: 'pump-b', kind: DEVICE.PUMP, x: 0, y: 3, load: 2, drains: { x: 2, y: 3 } },
    { id: 'lamp-b1', kind: DEVICE.LIGHT, x: 2, y: 0, load: 1 },
    { id: 'lamp-b2', kind: DEVICE.LIGHT, x: 4, y: 2, load: 1 },
  ],
  squads: [
    { id: 'alpha', x: 0, y: 1 },
    { id: 'bravo', x: 4, y: 4 },
  ],
  wires: [
    // 电池与照明的初始接线，照明开局就在耗电。
    E(0, 0, 1, 0), E(1, 0, 2, 0),
    // 孤立闭合环路：不含电源，测试"成环不生电"。
    E(4, 0, 5, 0), E(5, 0, 5, 1), E(5, 1, 4, 1), E(4, 1, 4, 0),
  ],
  fixedWires: [],
};

export const LEVEL_3 = {
  id: 'two-teams',
  name: '双队协同',
  brief: '两台电池分摊负载，重负载加热器必须暂时断开；上方检查点经中继供电，而中继只在水泵工作后才放行。两队分头行动、最后会合送电。',
  tiles: [
    '.......',
    '.......',
    '.......',
    '...#...',
    '.......',
    '...~...',
    '.......',
  ],
  sources: [
    { id: 'bat-c1', kind: SOURCE.BATTERY, x: 0, y: 0, charge: 18 },
    { id: 'bat-c2', kind: SOURCE.BATTERY, x: 0, y: 6, charge: 22 },
  ],
  devices: [
    // 上方检查点依赖中继：中继不工作，检查点即使通电也不算完成。
    { id: 'cp-c1', kind: DEVICE.CHECKPOINT, x: 6, y: 1, load: 2, requires: 'relay-c' },
    { id: 'cp-c2', kind: DEVICE.CHECKPOINT, x: 6, y: 6, load: 2 },
    { id: 'pump-c', kind: DEVICE.PUMP, x: 3, y: 4, load: 2, drains: { x: 3, y: 5 } },
    { id: 'relay-c', kind: DEVICE.RELAY, x: 4, y: 1, load: 1, requires: 'pump-c' },
    { id: 'heater-c', kind: DEVICE.LIGHT, x: 2, y: 2, load: 4 },
  ],
  squads: [
    { id: 'alpha', x: 1, y: 0 },
    { id: 'bravo', x: 1, y: 6 },
  ],
  wires: [
    // 上电池网：电池—加热器（重负载，开局即耗电），需要先卸载。
    E(0, 0, 1, 0), E(1, 0, 2, 0), E(2, 0, 2, 1), E(2, 1, 2, 2),
    // 下电池网：电池起步线，等待 bravo 接到水泵。
    E(0, 6, 1, 6),
  ],
  fixedWires: [],
};

export const LEVELS = [LEVEL_1, LEVEL_2, LEVEL_3];

export function getLevel(id) {
  const level = LEVELS.find((entry) => entry.id === id);
  if (!level) throw new Error(`unknown level id: ${id}`);
  return level;
}
