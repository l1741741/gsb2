/** 关卡定义与 ASCII 地图解析。 */

import type { Vec } from './types.ts';

export interface SwitchDef {
  id: string;
  at: Vec;
}

export interface DoorDef {
  id: string;
  at: Vec;
  /** 控制本门的开关 id。 */
  switchId: string;
  /**
   * false = 普通门：开关被踩住时打开。
   * true  = 反向门：开关未被踩时打开，被踩住时关闭。
   */
  inverted: boolean;
}

export interface LevelDef {
  id: string;
  name: string;
  width: number;
  height: number;
  /** "x,y" 集合。 */
  walls: ReadonlySet<string>;
  playerStart: Vec;
  exit: Vec;
  switches: SwitchDef[];
  doors: DoorDef[];
  /** 每次倒走回退的回合数（不足时回到第 0 回合）。 */
  rewindSteps: number;
  /** 本关允许的倒走次数预算。预算不随倒走恢复。 */
  maxRewinds: number;
}

export const key = (x: number, y: number): string => `${x},${y}`;

export interface LevelOptions {
  id: string;
  name: string;
  rows: string[];
  rewindSteps: number;
  maxRewinds: number;
  /** 反向门的 id 列表（地图中的大写字母）。 */
  invertedDoors?: string[];
}

/**
 * 地图字符：
 *   `#` 墙      `.` 地板
 *   `P` 玩家出生点（唯一）
 *   `E` 出口（唯一）
 *   `a`-`z` 开关，控制同名大写门
 *   `A`-`Z` 门，由同名小写开关控制
 */
export function parseLevel(opts: LevelOptions): LevelDef {
  const { rows } = opts;
  if (rows.length === 0) throw new Error(`关卡 ${opts.id}：地图为空`);
  const width = rows[0]!.length;
  const height = rows.length;

  const walls = new Set<string>();
  const switches: SwitchDef[] = [];
  const doors: DoorDef[] = [];
  let playerStart: Vec | null = null;
  let exit: Vec | null = null;

  rows.forEach((row, y) => {
    if (row.length !== width) {
      throw new Error(`关卡 ${opts.id}：第 ${y} 行宽度 ${row.length} 与首行 ${width} 不一致`);
    }
    [...row].forEach((ch, x) => {
      if (ch === '#') walls.add(key(x, y));
      else if (ch === '.') { /* 地板 */ }
      else if (ch === 'P') {
        if (playerStart) throw new Error(`关卡 ${opts.id}：出生点不唯一`);
        playerStart = { x, y };
      } else if (ch === 'E') {
        if (exit) throw new Error(`关卡 ${opts.id}：出口不唯一`);
        exit = { x, y };
      } else if (ch >= 'a' && ch <= 'z') {
        switches.push({ id: ch, at: { x, y } });
      } else if (ch >= 'A' && ch <= 'Z') {
        doors.push({
          id: ch,
          at: { x, y },
          switchId: ch.toLowerCase(),
          inverted: (opts.invertedDoors ?? []).includes(ch),
        });
      } else {
        throw new Error(`关卡 ${opts.id}：未知地图字符 "${ch}" (${x},${y})`);
      }
    });
  });

  if (!playerStart || !exit) throw new Error(`关卡 ${opts.id}：缺少出生点或出口`);

  const switchIds = new Set(switches.map((s) => s.id));
  for (const door of doors) {
    if (!switchIds.has(door.switchId)) {
      throw new Error(`关卡 ${opts.id}：门 ${door.id} 没有对应开关 ${door.switchId}`);
    }
  }
  const doorIds = new Set(doors.map((d) => d.id));
  for (const sw of switches) {
    if (![...doorIds].some((d) => d.toLowerCase() === sw.id)) {
      throw new Error(`关卡 ${opts.id}：开关 ${sw.id} 没有控制任何门`);
    }
  }
  if (opts.rewindSteps < 1) throw new Error(`关卡 ${opts.id}：rewindSteps 必须 >= 1`);
  if (opts.maxRewinds < 0) throw new Error(`关卡 ${opts.id}：maxRewinds 必须 >= 0`);

  return {
    id: opts.id,
    name: opts.name,
    width,
    height,
    walls,
    playerStart,
    exit,
    switches,
    doors,
    rewindSteps: opts.rewindSteps,
    maxRewinds: opts.maxRewinds,
  };
}
