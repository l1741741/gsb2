import type { Direction, Rect } from './types.ts';

export function centerX(rect: Rect): number {
  return rect.x + rect.width / 2;
}

export function centerY(rect: Rect): number {
  return rect.y + rect.height / 2;
}

export function squaredDistance(a: Rect, b: Rect): number {
  const dx = centerX(a) - centerX(b);
  const dy = centerY(a) - centerY(b);
  return dx * dx + dy * dy;
}

interface AxisProjection {
  start: number;
  end: number;
  center: number;
}

function project(rect: Rect, axis: Direction): AxisProjection {
  const horizontal = axis === 'left' || axis === 'right';
  return horizontal
    ? { start: rect.x, end: rect.x + rect.width, center: centerX(rect) }
    : { start: rect.y, end: rect.y + rect.height, center: centerY(rect) };
}

export function isForward(current: Rect, candidate: Rect, direction: Direction): boolean {
  const delta = centerOf(direction, candidate) - centerOf(direction, current);
  if (direction === 'left' || direction === 'up') return delta < 0;
  return delta > 0;
}

function centerOf(direction: Direction, rect: Rect): number {
  return direction === 'left' || direction === 'right' ? centerX(rect) : centerY(rect);
}

/**
 * Relative-position score for a direction. Lower rank wins. The projection on
 * the movement axis is the primary sort key, because a candidate in the same
 * row/column should beat a closer diagonal one; perpendicular closeness is the
 * tie-breaker.
 *
 * The comparison tuple is:
 *   [aligned, primaryGap, perpendicularGap, squaredCenterDistance, index]
 * where `aligned` is 0 when the candidate overlaps the current item on the
 * perpendicular axis. Gaps are measured between edges in the direction of
 * travel, so an item flush against the current one scores 0.
 */
export function scoreCandidate(
  direction: Direction,
  current: Rect,
  candidate: Rect,
  index: number,
): { aligned: boolean; primary: number; perpendicular: number; distanceSquared: number; rank: readonly number[] } {
  const horizontal = direction === 'left' || direction === 'right';
  const forwardSign = direction === 'left' || direction === 'up' ? -1 : 1;

  const currentMain = project(current, direction);
  const candidateMain = project(candidate, direction);
  const primaryGap = forwardSign > 0
    ? Math.max(0, candidateMain.start - currentMain.end)
    : Math.max(0, currentMain.start - candidateMain.end);

  // Perpendicular axis is the other one.
  const currentPerp = horizontal ? project(current, 'up') : project(current, 'left');
  const candidatePerp = horizontal ? project(candidate, 'up') : project(candidate, 'left');
  const perpendicularGap = intervalGap(currentPerp, candidatePerp);
  const aligned = perpendicularGap === 0;

  const mainCenterGap = Math.abs(candidateMain.center - currentMain.center);
  const perpCenterGap = Math.abs(candidatePerp.center - currentPerp.center);
  const distanceSquared = mainCenterGap * mainCenterGap + perpCenterGap * perpCenterGap;

  const rank = [
    aligned ? 0 : 1,
    aligned ? primaryGap : perpendicularGap,
    aligned ? perpendicularGap : primaryGap,
    distanceSquared,
    index,
  ];
  return { aligned, primary: primaryGap, perpendicular: perpendicularGap, distanceSquared, rank };
}

function intervalGap(a: AxisProjection, b: AxisProjection): number {
  if (a.end <= b.start) return b.start - a.end;
  if (b.end <= a.start) return a.start - b.end;
  return 0;
}

export function compareRank(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i] as number;
    const right = b[i] as number;
    if (left !== right) return left - right;
  }
  return 0;
}

export function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(max, Math.max(min, value));
}

export interface ScrollMetrics {
  maxX: number;
  maxY: number;
}

export function computeScrollMetrics(
  viewport: { width: number; height: number },
  content: { width: number; height: number },
): ScrollMetrics {
  return {
    maxX: Math.max(0, content.width - viewport.width),
    maxY: Math.max(0, content.height - viewport.height),
  };
}
