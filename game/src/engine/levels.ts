/**
 * 关卡定义与 ASCII 地图解析。
 *
 * 地图字符（每行等长）：
 *   # 墙   . 地板   P 玩家出生点   G 终点
 *   a-z    压力开关（组名即字母），被任意单位踩住即按下
 *   A-Z    门（组名 = 对应小写字母），同组开关按下或门格被占用时可通行
 */
import type { LevelDef, Pos } from './types.js';
import { posKey } from './types.js';

export interface ParsedLevel {
  def: LevelDef;
  width: number;
  height: number;
  /** 墙格 key 集合 "x,y"。 */
  walls: ReadonlySet<string>;
  spawn: Pos;
  goal: Pos;
  /** 开关组 -> 开关格坐标（同组可有多个压板）。 */
  switches: Readonly<Record<string, Pos[]>>;
  /** 门组 -> 门格坐标（同组可有多个门）。 */
  doors: Readonly<Record<string, Pos[]>>;
  /** 门格 key -> 组名（小写）。 */
  doorTileGroup: ReadonlyMap<string, string>;
  /** 开关格 key -> 组名（小写）。 */
  switchTileGroup: ReadonlyMap<string, string>;
  /** 原始字符矩阵（y -> 行字符数组），用于渲染。 */
  chars: string[][];
}

const ALLOWED = new Set(['#', '.', 'P', 'G']);

export class LevelFormatError extends Error {}

export function parseLevel(def: LevelDef): ParsedLevel {
  const rows = def.grid;
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new LevelFormatError(`关卡 ${def.id}: grid 不能为空`);
  }
  const height = rows.length;
  const width = rows[0]!.length;
  if (width === 0) throw new LevelFormatError(`关卡 ${def.id}: 地图宽度为 0`);

  const walls = new Set<string>();
  const switches: Record<string, Pos[]> = {};
  const doors: Record<string, Pos[]> = {};
  const doorTileGroup = new Map<string, string>();
  const switchTileGroup = new Map<string, string>();
  const chars: string[][] = [];
  let spawn: Pos | null = null;
  let goal: Pos | null = null;

  for (let y = 0; y < height; y += 1) {
    const row = rows[y]!;
    if (row.length !== width) {
      throw new LevelFormatError(
        `关卡 ${def.id}: 第 ${y} 行长度 ${row.length} 与首行 ${width} 不一致`,
      );
    }
    const line: string[] = [];
    for (let x = 0; x < width; x += 1) {
      const ch = row[x]!;
      line.push(ch);
      const key = posKey({ x, y });
      if (ch === '#') {
        walls.add(key);
      } else if (ch === 'P') {
        if (spawn) throw new LevelFormatError(`关卡 ${def.id}: 存在多个 P 出生点`);
        spawn = { x, y };
      } else if (ch === 'G') {
        if (goal) throw new LevelFormatError(`关卡 ${def.id}: 存在多个 G 终点`);
        goal = { x, y };
      } else if (ch >= 'a' && ch <= 'z') {
        (switches[ch] ??= []).push({ x, y });
        switchTileGroup.set(key, ch);
      } else if (ch >= 'A' && ch <= 'Z') {
        const group = ch.toLowerCase();
        (doors[group] ??= []).push({ x, y });
        doorTileGroup.set(key, group);
      } else if (!ALLOWED.has(ch)) {
        throw new LevelFormatError(`关卡 ${def.id}: 未知地图字符 '${ch}' @ (${x},${y})`);
      }
    }
    chars.push(line);
  }

  if (!spawn) throw new LevelFormatError(`关卡 ${def.id}: 缺少 P 出生点`);
  if (!goal) throw new LevelFormatError(`关卡 ${def.id}: 缺少 G 终点`);
  if (!Number.isInteger(def.rewindBudget) || def.rewindBudget <= 0) {
    throw new LevelFormatError(`关卡 ${def.id}: rewindBudget 必须是正整数`);
  }

  // 机关配对完整性：每个门组都要有对应开关，每个开关组都要有对应门。
  for (const group of Object.keys(doors)) {
    if (!switches[group] || switches[group]!.length === 0) {
      throw new LevelFormatError(`关卡 ${def.id}: 门组 ${group.toUpperCase()} 没有对应的开关 ${group}`);
    }
  }
  for (const group of Object.keys(switches)) {
    if (!doors[group] || doors[group]!.length === 0) {
      throw new LevelFormatError(`关卡 ${def.id}: 开关 ${group} 没有对应的门 ${group.toUpperCase()}`);
    }
  }

  return {
    def,
    width,
    height,
    walls,
    spawn,
    goal,
    switches,
    doors,
    doorTileGroup,
    switchTileGroup,
    chars,
  };
}

/**
 * 第一关：回声按板。
 * 玩家先走到开关 a 上，倒走 2 步回到岔路口，留下的影子会沿旧操作
 * 「下、下」走到开关上并常驻按住它；玩家趁机沿主走廊穿过门 A 到终点。
 * 参考解法见 solutions.ts（测试与 UI 回放共用同一串命令）。
 */
export const LEVEL_1: LevelDef = {
  id: 'echo-plate-1',
  name: '第一关 · 回声按板',
  brief: '倒走回到岔路口，让影子替你踩住开关，再穿过开启的门抵达终点。',
  hint: '先沿走廊向右走到岔口 (3,1)，再向下两步踩上开关 a；然后「倒走 2 步」。倒走后你向右走，影子会向下走向开关——等影子踩住开关、门 A 开启后，再一路向右。',
  rewindBudget: 3,
  grid: [
    '#############',
    '#P.......A.G#',
    '###.#########',
    '###a#########',
    '#############',
  ],
};

/**
 * 第二关：双影接力。
 * 两道门、两组开关，需要两次倒走各留下一个影子常驻按住一块压板；
 * 第一次倒走恢复的过去状态里已经包含第一个影子，回滚不会把它抹掉。
 * 倒走预算按「累计回滚步数」结算（参考解法共用 4 步，预算 8）。
 */
export const LEVEL_2: LevelDef = {
  id: 'double-relay-2',
  name: '第二关 · 双影接力',
  brief: '两道门各需要一个影子按住开关。分两次倒走，留下两个影子接力守板。',
  hint: '在第一个岔口 (3,1) 向下踩 a，倒走 2 步留影；等影子 #1 按住 a、门 A 开后右行到第二个岔口 (11,1)，向下踩 b，再倒走 2 步留影 #2。两个影子都会留在压板上。',
  rewindBudget: 8,
  grid: [
    '##################',
    '#P......A......BG#',
    '###.#######.######',
    '###a#######b######',
    '##################',
  ],
};

export const LEVELS: readonly LevelDef[] = [LEVEL_1, LEVEL_2];

export function getLevel(id: string): LevelDef {
  const found = LEVELS.find((l) => l.id === id);
  if (!found) throw new Error(`未知关卡 id: ${id}`);
  return found;
}
