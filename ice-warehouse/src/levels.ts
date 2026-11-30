import type { LevelDef, StaticLevel, Vec2 } from './types.ts';
import { Tile } from './types.ts';

/**
 * 字符地图图例：
 *   #  墙        .  普通地面     ~  冰面      ^  挡板
 *   P  玩家起点   X  箱子起点     G  停靠格
 *   1-9  开关板（第 N 组）       a-i  门（由同序号开关组控制，a=1 … i=9）
 *   *  默认组开关板               %  默认组门
 */

export const LEVELS: LevelDef[] = [
  {
    id: 'frozen-dock',
    name: '关卡一 · 冰道入门',
    hint: '冰上停不住：推一下，人和箱子都会沿冰滑到底，普通地面才能停。',
    rows: [
      '#########',
      '#...~...#',
      '#.......#',
      '#.~~~.^.#',
      '#.P~X~~G#',
      '#.~~~...#',
      '#.......#',
      '#########',
    ],
  },
  {
    id: 'held-open',
    name: '关卡二 · 以箱抵门',
    hint: '沿冰道把下方箱子推到尽头的开关上，门才会让开；箱子离板，门随即关闭。',
    rows: [
      '###########',
      '#.........#',
      '#.X.....G.#',
      '#.........#',
      '#####a#####',
      '#.........#',
      '#.P~~~~X~1#',
      '#.........#',
      '#.........#',
      '###########',
    ],
  },
];

const CHAR_TILE: Record<string, Tile> = {
  '#': Tile.Wall,
  '.': Tile.Floor,
  '~': Tile.Ice,
  '^': Tile.Bumper,
  G: Tile.Goal,
};

function groupOfPlate(ch: string): string {
  if (ch === '*') return 'g0';
  return `g${ch.charCodeAt(0) - '0'.charCodeAt(0)}`;
}

function groupOfDoor(ch: string): string {
  if (ch === '%') return 'g0';
  return `g${ch.charCodeAt(0) - 'a'.charCodeAt(0) + 1}`;
}

export function parseLevel(def: LevelDef): StaticLevel {
  const height = def.rows.length;
  const width = def.rows[0]?.length ?? 0;
  const tiles: Tile[][] = [];
  const doors = new Map<string, Vec2>();
  const doorGroup = new Map<string, string>();
  const plates = new Map<string, Vec2[]>();
  const goals: Vec2[] = [];
  let playerStart: Vec2 | null = null;
  const boxStarts: Vec2[] = [];

  def.rows.forEach((row, y) => {
    if (row.length !== width) {
      throw new Error(`关卡 ${def.id} 第 ${y} 行长度不一致`);
    }
    const line: Tile[] = [];
    for (let x = 0; x < row.length; x += 1) {
      const ch = row[x];
      const at: Vec2 = { x, y };
      if (ch === 'P') {
        if (playerStart) throw new Error(`关卡 ${def.id} 存在多个玩家起点`);
        playerStart = at;
        line.push(Tile.Floor);
      } else if (ch === 'X') {
        boxStarts.push(at);
        line.push(Tile.Floor);
      } else if (ch === '*' || (ch >= '1' && ch <= '9')) {
        const g = groupOfPlate(ch);
        if (!plates.has(g)) plates.set(g, []);
        plates.get(g)!.push(at);
        line.push(Tile.Plate);
      } else if (ch === '%' || (ch >= 'a' && ch <= 'i')) {
        const doorId = `door@${x},${y}`;
        doors.set(doorId, at);
        doorGroup.set(doorId, groupOfDoor(ch));
        line.push(Tile.Door);
      } else if (ch === 'G') {
        goals.push(at);
        line.push(Tile.Goal);
      } else if (ch in CHAR_TILE) {
        line.push(CHAR_TILE[ch]);
      } else {
        throw new Error(`关卡 ${def.id} 含未知字符 "${ch}"（位置 ${x},${y}）`);
      }
    }
    tiles.push(line);
  });

  if (!playerStart) throw new Error(`关卡 ${def.id} 缺少玩家起点 P`);
  if (goals.length === 0) throw new Error(`关卡 ${def.id} 缺少停靠格 G`);
  if (goals.length > boxStarts.length) {
    throw new Error(`关卡 ${def.id}：箱子数 ${boxStarts.length} 少于停靠格数 ${goals.length}`);
  }
  for (const [doorId, g] of doorGroup) {
    if (!plates.has(g)) throw new Error(`关卡 ${def.id}：门 ${doorId} 的开关组 ${g} 不存在`);
  }
  for (const g of plates.keys()) {
    const controlled = [...doorGroup.values()].includes(g);
    if (!controlled) throw new Error(`关卡 ${def.id}：开关组 ${g} 没有控制任何门`);
  }

  return {
    def,
    width,
    height,
    tiles,
    doors,
    doorGroup,
    plates,
    goals,
    playerStart,
    boxStarts,
  };
}
