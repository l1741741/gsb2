/** 内置关卡与参考解法（也是测试与演示共用的剧本）。 */

import { parseLevel, type LevelDef } from './level.ts';
import { move, rewind, wait, type Command } from './types.ts';

/**
 * 第一关「第一道门」：开关与门隔了一格，玩家独自踩开关后来不及进门，
 * 必须倒走 3 回合，让影子替自己踩住开关。
 *
 *   #########
 *   #.......#
 *   #.Pd.D.E#
 *   #.......#
 *   #########
 */
export const LEVEL_1: LevelDef = parseLevel({
  id: 'level-1',
  name: '第一道门',
  rows: [
    '#########',
    '#.......#',
    '#.Pd.D.E#',
    '#.......#',
    '#########',
  ],
  rewindSteps: 3,
  maxRewinds: 1,
});

/**
 * 第二关「长走廊」：先自助通过门 A（踩住 a 直接过），走到走廊尽头后
 * 必须倒走 5 回合，让影子沿来路回到开关 b 上按住，玩家才能穿过门 B。
 *
 *   ############
 *   #..........#
 *   #.PaA......#
 *   #.#######..#
 *   #.########.#
 *   #E.B.b.....#
 *   ############
 */
export const LEVEL_2: LevelDef = parseLevel({
  id: 'level-2',
  name: '长走廊',
  rows: [
    '############',
    '#..........#',
    '#.PaA......#',
    '#.#######..#',
    '#.########.#',
    '#E.B.b.....#',
    '############',
  ],
  rewindSteps: 5,
  maxRewinds: 1,
});

const R = () => move('right');
const L = () => move('left');
const D = () => move('down');
const W = () => wait();

/** 第一关参考解法：先踩住开关并等待凑满脚本，再倒走让影子接班。 */
export const LEVEL_1_SOLUTION: Command[] = [
  R(), W(), W(),
  rewind(),
  R(), R(), R(), R(), R(),
];

/** 第二关参考解法：自助过门 A，走到 b 后倒走，影子回 b 按住，玩家穿门 B。 */
export const LEVEL_2_SOLUTION: Command[] = [
  R(), R(), R(), R(), R(), R(), R(), R(),
  D(), D(), D(),
  L(), L(), L(), L(), L(),
  W(), W(),
  rewind(),
  L(), L(), L(), L(), L(), L(), L(),
];

export const LEVELS: { level: LevelDef; solution: Command[] }[] = [
  { level: LEVEL_1, solution: LEVEL_1_SOLUTION },
  { level: LEVEL_2, solution: LEVEL_2_SOLUTION },
];
