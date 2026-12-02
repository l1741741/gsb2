import type { BoxState, CraneState } from './types.js';

/** Columns covered by a box footprint (size 1 or 2). */
export function boxColumns(box: Pick<BoxState, 'col' | 'size'>): number[] {
  return Array.from({ length: box.size }, (_, i) => box.col + i);
}

export function columnOverlap(
  a: Pick<BoxState, 'col' | 'size'>,
  col: number,
): boolean {
  return col >= a.col && col < a.col + a.size;
}

export function footprintsOverlap(a: BoxState, b: BoxState): boolean {
  return a.col < b.col + b.size && b.col < a.col + a.size;
}

/** Half-open level intervals: [top, top + size). */
export function levelOverlap(
  topA: number,
  sizeA: number,
  topB: number,
  sizeB: number,
): boolean {
  return topA < topB + sizeB && topB < topA + sizeA;
}

/** A hook point at `hookLevel` lies inside a box's level interval. */
export function hookInsideBox(hookLevel: number, box: BoxState): boolean {
  return hookLevel >= box.top && hookLevel < box.top + box.size;
}

/** Two crane hooks collide only on the same rail, same cell and same level. */
export function hooksCollide(a: CraneState, b: CraneState): boolean {
  return a.rail === b.rail && a.col === b.col && a.level === b.level;
}

/**
 * Full horizontal collision of two boxes: their footprints share a column and
 * their level intervals overlap. Boxes at different heights with a real gap
 * do not collide, so carrying one box over a lower one is legal.
 */
export function boxesCollide(a: BoxState, b: BoxState): boolean {
  return footprintsOverlap(a, b) && levelOverlap(a.top, a.size, b.top, b.size);
}
