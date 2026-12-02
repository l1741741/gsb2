import type { LevelSpec } from './types.js';

/**
 * Two hand-built levels.
 *
 * Level 1 forces a handover: a buffer gate stops crane A at column 3, so the
 * small box (goal at column 7) can only cross the gate by being passed to
 * crane B, which starts on the other side. A pit at column 5 rejects any
 * attempt to place a box half-supported over it.
 */
export const LEVEL_1: LevelSpec = {
  id: 'L1',
  name: '关卡一 · 交接',
  brief: 'A 车被限位门挡住，必须把小箱交接给 B 车，再由 B 车送到右侧坑位后的目标格。',
  width: 9,
  maxLevel: 2,
  pits: [5],
  gates: { 0: [3] },
  cranes: [
    { id: 'A', rail: 0, col: 1, level: 0 },
    { id: 'B', rail: 1, col: 4, level: 0 },
  ],
  boxes: [{ id: 's1', size: 1, col: 1, top: 0 }],
  goals: [{ boxId: 's1', col: 7 }],
};

/**
 * Level 2 forces synchronized dual-crane work: the size-2 (double-height)
 * box can only be gripped by both cranes together, and every grip/lift/lower/
 * move of it moves both cranes in lockstep. Single-crane commands that would
 * leave one end unsupported are rejected. A two-cell pit rejects half-over-pit
 * placement of the large box and rejects straddling a size-1 box.
 */
export const LEVEL_2: LevelSpec = {
  id: 'L2',
  name: '关卡二 · 双机同移',
  brief: '大件需要两车共同托举并同步移动；注意坑位承托，小箱可用来演示越顶与半悬空拒收。',
  width: 10,
  maxLevel: 4,
  pits: [4, 5],
  gates: {},
  cranes: [
    { id: 'A', rail: 0, col: 1, level: 0 },
    { id: 'B', rail: 1, col: 2, level: 0 },
  ],
  boxes: [
    { id: 'big', size: 2, col: 1, top: 0 },
    // One clear column past the big box's goal (cols 7-8): after placing it,
    // crane B (at col 8) steps right to grip this box, lifts it over the big
    // box, and carries it to its own goal at col 0.
    { id: 'small', size: 1, col: 9, top: 0 },
  ],
  goals: [
    { boxId: 'big', col: 7 },
    { boxId: 'small', col: 0 },
  ],
};

export const LEVELS: readonly LevelSpec[] = Object.freeze([LEVEL_1, LEVEL_2]);

export function getLevel(id: string): LevelSpec {
  const found = LEVELS.find((level) => level.id === id);
  if (!found) throw new RangeError(`unknown level: ${id}`);
  return found;
}
