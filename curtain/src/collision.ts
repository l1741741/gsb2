import type { CircleObstacle, Obstacle, RectObstacle, Vec2 } from './types.ts';
import { sub } from './math.ts';

export interface ProjectionResult {
  /** 投影到障碍边界外（保留结点半径间隙）后的位置。 */
  position: Vec2;
  /** 投影前沿法线深入障碍的距离；0 表示原本就在外部。 */
  penetration: number;
  /** 朝外的法线方向。 */
  normal: Vec2;
}

const EPSILON = 1e-9;

/**
 * 把点投影到矩形外侧（与矩形保持 nodeRadius 间隙）。
 * 点在矩形内部时按穿透最浅的轴推出。
 */
export function projectOutOfRect(point: Vec2, rect: RectObstacle, nodeRadius: number): ProjectionResult {
  const minX = rect.x - nodeRadius;
  const maxX = rect.x + rect.width + nodeRadius;
  const minY = rect.y - nodeRadius;
  const maxY = rect.y + rect.height + nodeRadius;

  if (point.x >= minX && point.x <= maxX && point.y >= minY && point.y <= maxY) {
    const distLeft = point.x - minX;
    const distRight = maxX - point.x;
    const distTop = point.y - minY;
    const distBottom = maxY - point.y;
    const minDepth = Math.min(distLeft, distRight, distTop, distBottom);
    if (minDepth === distLeft) {
      return { position: { x: minX, y: point.y }, penetration: distLeft, normal: { x: -1, y: 0 } };
    }
    if (minDepth === distRight) {
      return { position: { x: maxX, y: point.y }, penetration: distRight, normal: { x: 1, y: 0 } };
    }
    if (minDepth === distTop) {
      return { position: { x: point.x, y: minY }, penetration: distTop, normal: { x: 0, y: -1 } };
    }
    return { position: { x: point.x, y: maxY }, penetration: distBottom, normal: { x: 0, y: 1 } };
  }
  return { position: point, penetration: 0, normal: { x: 0, y: 0 } };
}

/** 把点投影到圆形障碍外侧。 */
export function projectOutOfCircle(point: Vec2, circle: CircleObstacle, nodeRadius: number): ProjectionResult {
  const delta = sub(point, { x: circle.x, y: circle.y });
  const minDistance = circle.radius + nodeRadius;
  const current = Math.hypot(delta.x, delta.y);
  if (current >= minDistance) {
    return { position: point, penetration: 0, normal: { x: 0, y: 0 } };
  }
  if (current > EPSILON) {
    const normal = { x: delta.x / current, y: delta.y / current };
    return {
      position: { x: circle.x + normal.x * minDistance, y: circle.y + normal.y * minDistance },
      penetration: minDistance - current,
      normal,
    };
  }
  // 点恰好落在圆心：缺少方向信息，约定向上推出并标记深度。
  return {
    position: { x: circle.x, y: circle.y - minDistance },
    penetration: minDistance,
    normal: { x: 0, y: -1 },
  };
}

export function projectOutOfObstacle(point: Vec2, obstacle: Obstacle, nodeRadius: number): ProjectionResult {
  return obstacle.kind === 'rect'
    ? projectOutOfRect(point, obstacle, nodeRadius)
    : projectOutOfCircle(point, obstacle, nodeRadius);
}

/**
 * 线段与轴对齐矩形是否在内部相交（slab 法）。
 * 用于检测一个积分步内结点是否整段扫过了箱子。
 */
export function segmentCrossesRect(from: Vec2, to: Vec2, rect: RectObstacle, nodeRadius: number): boolean {
  const minX = rect.x - nodeRadius;
  const maxX = rect.x + rect.width + nodeRadius;
  const minY = rect.y - nodeRadius;
  const maxY = rect.y + rect.height + nodeRadius;

  const dx = to.x - from.x;
  const dy = to.y - from.y;
  let tEnter = 0;
  let tExit = 1;

  const axes: Array<[number, number, number, number]> = [
    [dx, from.x - minX, from.x - maxX, dx],
    [dy, from.y - minY, from.y - maxY, dy],
  ];
  for (const [delta, near, far] of axes) {
    if (Math.abs(delta) < EPSILON) {
      // 线段平行于该轴：若起点在 slab 之外则不可能相交。
      if (near < 0 || far > 0) return false;
      continue;
    }
    const t1 = -near / delta;
    const t2 = -far / delta;
    const tNear = Math.min(t1, t2);
    const tFar = Math.max(t1, t2);
    tEnter = Math.max(tEnter, tNear);
    tExit = Math.min(tExit, tFar);
    if (tEnter > tExit) return false;
  }
  return tExit >= 0 && tEnter <= 1;
}

/** 线段是否穿过圆形障碍内部。 */
export function segmentCrossesCircle(from: Vec2, to: Vec2, circle: CircleObstacle, nodeRadius: number): boolean {
  const minDistance = circle.radius + nodeRadius;
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const fx = from.x - circle.x;
  const fy = from.y - circle.y;
  const a = dx * dx + dy * dy;
  const b = 2 * (fx * dx + fy * dy);
  const c = fx * fx + fy * fy - minDistance * minDistance;
  if (a < EPSILON) return c <= 0;
  const discriminant = b * b - 4 * a * c;
  if (discriminant < 0) return false;
  const root = Math.sqrt(discriminant);
  const t1 = (-b - root) / (2 * a);
  const t2 = (-b + root) / (2 * a);
  return t2 >= 0 && t1 <= 1;
}

export function segmentCrossesObstacle(from: Vec2, to: Vec2, obstacle: Obstacle, nodeRadius: number): boolean {
  return obstacle.kind === 'rect'
    ? segmentCrossesRect(from, to, obstacle, nodeRadius)
    : segmentCrossesCircle(from, to, obstacle, nodeRadius);
}

/**
 * 对一条扫掠路径做分级判定：
 * - tunnel：起点与终点都在障碍外，且线段真正穿过障碍内部
 *   （内部采样点深入超过 shallowLimit）。仅在边界/棱上擦过不算穿透；
 * - deep：终点刺入障碍，深度超过 shallowLimit（投影已不可靠）；
 * - shallow：终点刺入但较浅，交给位置投影推出；
 * - clear：未接触。
 */
export type SweepVerdict = 'clear' | 'shallow' | 'deep' | 'tunnel';

export function classifySweep(
  from: Vec2,
  to: Vec2,
  obstacle: Obstacle,
  nodeRadius: number,
  shallowLimit: number,
): SweepVerdict {
  const endProjection = projectOutOfObstacle(to, obstacle, nodeRadius);
  const endInside = endProjection.penetration > 0;
  const startProjection = projectOutOfObstacle(from, obstacle, nodeRadius);
  // 终点在障碍内：只按刺入深度区分浅/深，与线段是否穿越无关。
  if (endInside) {
    return endProjection.penetration > shallowLimit ? 'deep' : 'shallow';
  }
  // 两端都在外部：用线段内部多点的刺入深度区分「穿透」与「沿棱擦过」，
  // 多点采样避免极短高速步只在两端之间一闪而过的漏检。
  if (startProjection.penetration === 0 && segmentCrossesObstacle(from, to, obstacle, nodeRadius)) {
    for (const fraction of [0.25, 0.5, 0.75]) {
      const sample = {
        x: from.x + (to.x - from.x) * fraction,
        y: from.y + (to.y - from.y) * fraction,
      };
      const depth = projectOutOfObstacle(sample, obstacle, nodeRadius).penetration;
      if (depth > shallowLimit) return 'tunnel';
    }
  }
  return 'clear';
}
