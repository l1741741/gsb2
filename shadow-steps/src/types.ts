/** 基础类型：方向、动作、指令。 */

export type Dir = 'up' | 'down' | 'left' | 'right';

export interface Vec {
  x: number;
  y: number;
}

export const DIRS: Record<Dir, Vec> = {
  up: { x: 0, y: -1 },
  down: { x: 0, y: 1 },
  left: { x: -1, y: 0 },
  right: { x: 1, y: 0 },
};

export const DIR_NAMES: Record<Dir, string> = {
  up: '上',
  down: '下',
  left: '左',
  right: '右',
};

/** 玩家每回合提交的动作（会被记入操作日志，倒走后由影子重放）。 */
export type Action = { type: 'move'; dir: Dir } | { type: 'wait' };

/** 玩家指令 = 回合动作 + 元动作「倒走」。重开由引擎方法单独提供。 */
export type Command = Action | { type: 'rewind' };

export const move = (dir: Dir): Action => ({ type: 'move', dir });
export const wait = (): Action => ({ type: 'wait' });
export const rewind = (): Command => ({ type: 'rewind' });
