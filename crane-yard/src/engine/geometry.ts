/**
 * 网格几何、高程/承托与占用查询等纯函数。
 * 所有坐标均为离散格坐标，引擎规则只依赖这里的函数，与渲染无关。
 */
import type { BoxDef, BoxState, CraneId, LevelDef, Rect } from './types.ts';
import { CRANE_IDS } from './types.ts';

export const MAX_LIFT = 4;
/** 坑底承托面高程；普通地面承托面高程为 0。 */
export const PIT_FLOOR_Z = -1;
export const GROUND_TOP_Z = 0;

export function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

/** 矩形覆盖的所有格子（含端点）。 */
export function cellsOf(r: Rect): Array<{ x: number; y: number }> {
  const out: Array<{ x: number; y: number }> = [];
  for (let y = r.y; y < r.y + r.d; y += 1) {
    for (let x = r.x; x < r.x + r.w; x += 1) {
      out.push({ x, y });
    }
  }
  return out;
}

/** 两个格矩形是否在平面上相交（共享至少一个格）。 */
export function rectsOverlap(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.d && b.y < a.y + a.d;
}

export function rectContainsCell(r: Rect, x: number, y: number): boolean {
  return x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.d;
}

export function boxRect(def: BoxDef, b: BoxState): Rect {
  return { x: b.x, y: b.y, w: def.w, d: def.d };
}

/** 竖直层区间是否相交：[z, z+h) 为箱子占用的整数层。 */
export function verticalOverlap(za: number, ha: number, zb: number, hb: number): boolean {
  return za < zb + hb && zb < za + ha;
}

export function railY(level: LevelDef, crane: CraneId): number {
  return crane === 'A' ? level.railA : level.railB;
}

/** 吊车挂钩（吊钩正下方）所在格。 */
export function hookCell(level: LevelDef, crane: { id: CraneId; x: number }): { x: number; y: number } {
  return { x: crane.x, y: railY(level, crane.id) };
}

/** 格子地形：坑位区域返回坑底高程，其余棋盘内格子为普通地面。棋盘外返回 null。 */
export function terrainTopAt(level: LevelDef, x: number, y: number): number | null {
  if (x < 0 || y < 0 || x >= level.cols || y >= level.rows) return null;
  for (const pit of level.pits) {
    if (rectContainsCell(pit, x, y)) return PIT_FLOOR_Z;
  }
  return GROUND_TOP_Z;
}

export function pitAt(level: LevelDef, x: number, y: number) {
  return level.pits.find((p) => rectContainsCell(p, x, y)) ?? null;
}

/** 矩形是否完全在棋盘内。 */
export function rectInBoard(level: LevelDef, r: Rect): boolean {
  return r.x >= 0 && r.y >= 0 && r.x + r.w <= level.cols && r.y + r.d <= level.rows;
}

/**
 * 承托面检查（落放 / 同步落放）。
 * 返回每个足迹格在底面高程 z 处是否有承托：
 *  - 地形顶面恰好等于 z（地面 z=0 / 坑底 z=-1）；
 *  - 或某个已落地箱子的顶面（o.z + o.h）恰好等于 z 且覆盖该格（堆叠）。
 * 只要有任意一格没有同高承托，就会出现“半个箱子漂在坑上 / 悬空”。
 */
export interface SupportCheck {
  supported: boolean;
  /** 缺少同高承托的格子及原因（用于冲突说明与高亮）。 */
  missing: Array<{ x: number; y: number; reason: string }>;
}

export function checkSupport(
  level: LevelDef,
  def: BoxDef,
  box: BoxState,
  boxes: Record<string, BoxState>,
  defs: Record<string, BoxDef>,
): SupportCheck {
  const missing: SupportCheck['missing'] = [];
  for (const cell of cellsOf(boxRect(def, box))) {
    const terrain = terrainTopAt(level, cell.x, cell.y);
    if (terrain === box.z) continue; // 地形直接承托且高程一致
    let stacked = false;
    for (const otherId of Object.keys(boxes)) {
      if (otherId === def.id) continue;
      const other = boxes[otherId]!;
      if (other.status !== 'grounded') continue;
      const otherDef = defs[otherId]!;
      if (other.z + otherDef.h !== box.z) continue; // 顶面必须与箱底同高
      if (rectContainsCell(boxRect(otherDef, other), cell.x, cell.y)) {
        stacked = true;
        break;
      }
    }
    if (!stacked) {
      const reason =
        terrain === PIT_FLOOR_Z
          ? `格 (${cell.x},${cell.y}) 是坑口，坑底高程 ${PIT_FLOOR_Z}，箱底却在 ${box.z}`
          : terrain === GROUND_TOP_Z
            ? `格 (${cell.x},${cell.y}) 是地面，承托高程 0，箱底却在 ${box.z}`
            : `格 (${cell.x},${cell.y}) 在棋盘外，无承托面`;
      missing.push({ x: cell.x, y: cell.y, reason });
    }
  }
  return { supported: missing.length === 0, missing };
}

/**
 * 体积碰撞检查：候选箱子变换与所有其他箱子比较。
 * 平面足迹相交 且 竖直层区间相交 才算冲突——
 * 因此“升高到足够高度越过”是合法的，而同高度横穿会被阻止。
 */
export function findBoxCollisions(
  defs: Record<string, BoxDef>,
  boxes: Record<string, BoxState>,
  movingId: BoxIdString,
  candidate: { x: number; y: number; z: number },
): Array<{ boxId: string; cells: Array<{ x: number; y: number }> }> {
  const movingDef = defs[movingId]!;
  const candidateRect: Rect = { x: candidate.x, y: candidate.y, w: movingDef.w, d: movingDef.d };
  const hits: Array<{ boxId: string; cells: Array<{ x: number; y: number }> }> = [];
  for (const otherId of Object.keys(boxes)) {
    if (otherId === movingId) continue;
    const other = boxes[otherId]!;
    const otherDef = defs[otherId]!;
    if (!verticalOverlap(candidate.z, movingDef.h, other.z, otherDef.h)) continue;
    const otherRect = boxRect(otherDef, other);
    if (!rectsOverlap(candidateRect, otherRect)) continue;
    const overlapCells = cellsOf(candidateRect).filter((c) => rectContainsCell(otherRect, c.x, c.y));
    hits.push({ boxId: otherId, cells: overlapCells });
  }
  return hits;
}

type BoxIdString = string;

/**
 * 吊运中的地形约束：箱子底面不得低于其足迹下的地形顶面
 * （防止把箱子“降进地面”或从坑壁侧面穿过去）。
 */
export function checkCarryTerrain(
  level: LevelDef,
  def: BoxDef,
  candidate: { x: number; y: number; z: number },
): Array<{ x: number; y: number; reason: string }> {
  const bad: Array<{ x: number; y: number; reason: string }> = [];
  for (const cell of cellsOf({ x: candidate.x, y: candidate.y, w: def.w, d: def.d })) {
    const top = terrainTopAt(level, cell.x, cell.y);
    if (top === null) {
      bad.push({ x: cell.x, y: cell.y, reason: `格 (${cell.x},${cell.y}) 超出棋盘` });
    } else if (candidate.z < top) {
      bad.push({
        x: cell.x,
        y: cell.y,
        reason: `箱底高程 ${candidate.z} 低于承托面高程 ${top}（格 ${cell.x},${cell.y}）`,
      });
    }
  }
  return bad;
}

/** 两台吊车的轨道次序不变量：A 的列不得严格大于 B 的列（同列对齐允许）。 */
export function orderViolation(level: LevelDef, next: Record<CraneId, { x: number }>): CraneId | null {
  void level;
  if (next.A.x > next.B.x) return 'A';
  if (next.B.x < next.A.x) return 'B';
  return null;
}

/** 状态的稳定序列化键（用于 BFS 去重；步数由搜索深度决定，不进键）。 */
export function stateKey(state: {
  cranes: Record<CraneId, { x: number; lift: number; grip: { boxId: string; kind: string; offsetX: number; offsetY: number } | null }>;
  boxes: Record<string, { x: number; y: number; z: number; status: string }>;
}): string {
  const c = CRANE_IDS.map((id) => {
    const cr = state.cranes[id]!;
    const g = cr.grip ? `${cr.grip.boxId}:${cr.grip.kind}:${cr.grip.offsetX},${cr.grip.offsetY}` : '-';
    return `${id}=${cr.x},${cr.lift},${g}`;
  }).join('|');
  const b = Object.keys(state.boxes)
    .sort()
    .map((id) => {
      const bx = state.boxes[id]!;
      return `${id}:${bx.x},${bx.y},${bx.z},${bx.status}`;
    })
    .join('|');
  return `${c}#${b}`;
}
