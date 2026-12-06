/**
 * Track model: a resampled, closed centre line with arc-length progress.
 *
 * A car sample is never matched by raw nearest point alone. The matcher asks
 * for a position *near the progress the car was already at*, so parallel
 * straights a few metres apart, a hairpin that runs back beside itself, or a
 * crossover cannot teleport a sample to the wrong part of the lap.
 *
 * Conventions:
 * - The centre line is closed (first and last point coincide; the duplicate is
 *   removed on load) and its point order is the data's intended racing order.
 * - Sector gates are listed in that order. If their measured progress runs
 *   backwards against the centre line, the centre line is reversed so the
 *   sector order defines the racing direction.
 * - Progress 0 is the centre-line point nearest the start/finish midpoint.
 * - Each gate is oriented so that a forward crossing goes from its left side to
 *   its right side. That makes crossing direction +1 mean "in the racing
 *   direction", independent of how the input file happened to list from/to.
 */

import type { GateData, TrackData, Vec2 } from './track.js';
import {
  add,
  closestPointOnSegment,
  cross,
  distance as gap,
  normalise,
  scale,
  segmentIntersection,
  sub,
} from './geometry.js';

export interface CentreLinePoint {
  readonly x: number;
  readonly y: number;
  /** Arc length from the start/finish line, 0 <= s < totalLength. */
  readonly s: number;
  /** Unit tangent pointing in the direction of increasing progress. */
  readonly tangent: Vec2;
}

export interface MeasuredGate {
  readonly id: string;
  /** Oriented so that a valid forward crossing has direction +1. */
  readonly from: Vec2;
  readonly to: Vec2;
  readonly midpoint: Vec2;
  readonly length: number;
  /** Arc-length progress of the gate's centre, in [0, totalLength). */
  readonly progress: number;
  /** Centre-line tangent at the gate. */
  readonly tangent: Vec2;
}

export interface MeasuredTrack {
  readonly data: TrackData;
  readonly unit: string;
  readonly points: readonly CentreLinePoint[];
  readonly totalLength: number;
  readonly spacing: number;
  /** Perpendicular distance beyond which a sample counts as off track. */
  readonly locateDistance: number;
  readonly startFinish: MeasuredGate;
  readonly sectors: readonly MeasuredGate[];
  readonly warnings: readonly string[];
  readonly bounds: { readonly minX: number; readonly minY: number; readonly maxX: number; readonly maxY: number };
  readonly reversedCentreLine: boolean;
}

export interface MeasureOptions {
  readonly spacing?: number;
  readonly locateDistance?: number;
}

export interface Projection {
  readonly s: number;
  readonly distance: number;
  readonly point: Vec2;
  readonly index: number;
  /** Parameter along the segment [index, index+1]. */
  readonly t: number;
}

const DEFAULT_SPACING = 1;
const DEFAULT_LOCATE_DISTANCE = 10;
const EPSILON = 1e-9;

export class TrackGeometryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TrackGeometryError';
  }
}

function cleanClosedLine(raw: readonly Vec2[]): Vec2[] {
  const points: Vec2[] = [];
  for (const point of raw) {
    const previous = points[points.length - 1];
    if (previous && gap(previous, point) < 1e-6) continue;
    points.push({ x: point.x, y: point.y });
  }
  if (points.length > 1 && gap(points[0]!, points[points.length - 1]!) < 1e-6) points.pop();
  return points;
}

interface Resampled {
  readonly points: CentreLinePoint[];
  readonly totalLength: number;
}

/** Subdivide each closed-line segment so samples are no more than `spacing` apart. */
function resampleClosed(raw: readonly Vec2[], spacing: number): Resampled {
  const points: CentreLinePoint[] = [];
  let s = 0;
  const count = raw.length;
  for (let i = 0; i < count; i += 1) {
    const current = raw[i]!;
    const next = raw[(i + 1) % count]!;
    const segmentLength = gap(current, next);
    if (segmentLength < EPSILON) continue;
    const tangent = normalise(sub(next, current));
    const steps = Math.max(1, Math.ceil(segmentLength / spacing));
    for (let step = 0; step < steps; step += 1) {
      const ratio = step / steps;
      const point = add(current, scale(sub(next, current), ratio));
      points.push({ x: point.x, y: point.y, s: s + segmentLength * ratio, tangent });
    }
    s += segmentLength;
  }
  return { points, totalLength: s };
}

/** Nearest projection of a point onto the resampled closed line. */
export function projectOnLine(
  points: readonly CentreLinePoint[],
  totalLength: number,
  point: Vec2,
): Projection {
  let best: Projection = {
    s: 0,
    distance: Infinity,
    point: points[0] ?? { x: 0, y: 0 },
    index: 0,
    t: 0,
  };
  for (let i = 0; i < points.length; i += 1) {
    const a = points[i]!;
    const b = points[(i + 1) % points.length]!;
    const segmentLength = gap(a, b);
    if (segmentLength < EPSILON) continue;
    const hit = closestPointOnSegment(point, a, b);
    if (hit.distance < best.distance) {
      let s = a.s + segmentLength * hit.t;
      if (s >= totalLength) s -= totalLength;
      best = { s, distance: hit.distance, point: hit.point, index: i, t: hit.t };
    }
  }
  return best;
}

/** Signed shortest difference b - a on a circle of circumference total. */
export function wrapDelta(b: number, a: number, total: number): number {
  let delta = (b - a) % total;
  if (delta > total / 2) delta -= total;
  if (delta <= -total / 2) delta += total;
  return delta;
}

export function wrapProgress(s: number, total: number): number {
  return ((s % total) + total) % total;
}

/** Interpolated position and tangent at arc-length progress s. */
export function pointAt(
  points: readonly CentreLinePoint[],
  totalLength: number,
  s: number,
): { x: number; y: number; tangent: Vec2 } {
  const target = wrapProgress(s, totalLength);
  let low = 0;
  let high = points.length - 1;
  let index = 0;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (points[mid]!.s <= target) {
      index = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  const a = points[index]!;
  const b = points[(index + 1) % points.length]!;
  const span = index === points.length - 1 ? totalLength - a.s : b.s - a.s;
  let ratio = span > 0 ? (target - a.s) / span : 0;
  ratio = Math.max(0, Math.min(1, ratio));
  return {
    x: a.x + (b.x - a.x) * ratio,
    y: a.y + (b.y - a.y) * ratio,
    tangent: normalise(sub(b, a)),
  };
}

/** Rotate progress so the resampled point nearest `origin` becomes s = 0. */
function rotateToProgressOrigin(
  points: readonly CentreLinePoint[],
  totalLength: number,
  origin: Vec2,
): CentreLinePoint[] {
  let best = 0;
  let bestDistance = Infinity;
  for (let i = 0; i < points.length; i += 1) {
    const d = gap(points[i]!, origin);
    if (d < bestDistance) {
      bestDistance = d;
      best = i;
    }
  }
  const originS = points[best]!.s;
  const rotated: CentreLinePoint[] = [];
  for (let i = 0; i < points.length; i += 1) {
    const point = points[(best + i) % points.length]!;
    rotated.push({ x: point.x, y: point.y, s: wrapProgress(point.s - originS, totalLength), tangent: point.tangent });
  }
  for (let i = 0; i < rotated.length; i += 1) {
    const current = rotated[i]!;
    const next = rotated[(i + 1) % rotated.length]!;
    rotated[i] = { ...current, tangent: normalise(sub(next, current)) };
  }
  return rotated;
}

/**
 * Use the declared sector order to establish the racing direction. Sector gate
 * midpoints are projected onto the preliminary centre line; if their progress
 * mostly decreases, the point order is opposite to the racing order and the
 * line is reversed. Mixed sequences keep the file's order and warn.
 */
function orientWithSectors(
  raw: readonly Vec2[],
  sectors: readonly GateData[],
  spacing: number,
  warnings: string[],
): { raw: Vec2[]; reversed: boolean } {
  if (sectors.length === 0) return { raw: [...raw], reversed: false };
  const preliminary = resampleClosed(raw, spacing);
  const total = preliminary.totalLength;
  const progress = sectors.map((gate) => projectOnLine(preliminary.points, total, gateMidpoint(gate)).s);
  let forward = 0;
  let backward = 0;
  for (let i = 1; i < progress.length; i += 1) {
    const delta = wrapDelta(progress[i]!, progress[i - 1]!, total);
    if (delta > 0) forward += 1;
    else if (delta < 0) backward += 1;
  }
  if (forward === 0 && backward > 0) return { raw: [...raw].reverse(), reversed: true };
  if (backward > forward) {
    warnings.push('赛段线顺序与中心线点序相反，已按赛段顺序反转赛车方向');
    return { raw: [...raw].reverse(), reversed: true };
  }
  if (backward > 0) warnings.push('赛段线并非沿中心线单调排列，请核对数据');
  return { raw: [...raw], reversed: false };
}

function gateMidpoint(gate: { readonly from: Vec2; readonly to: Vec2 }): Vec2 {
  return scale(add(gate.from, gate.to), 0.5);
}

/**
 * Orient a gate so a forward crossing is left -> right, then measure its
 * progress from the centre-line crossing nearest the gate's midpoint.
 */
function measureGate(
  gate: { readonly id: string; readonly from: Vec2; readonly to: Vec2 },
  points: readonly CentreLinePoint[],
  totalLength: number,
  spacing: number,
  warnings: string[],
): MeasuredGate {
  const midpoint = gateMidpoint(gate);
  let from = { x: gate.from.x, y: gate.from.y };
  let to = { x: gate.to.x, y: gate.to.y };

  const hits: { s: number; point: Vec2; distance: number }[] = [];
  for (let i = 0; i < points.length; i += 1) {
    const a = points[i]!;
    const b = points[(i + 1) % points.length]!;
    const segmentLength = gap(a, b);
    if (segmentLength < EPSILON) continue;
    const hit = segmentIntersection(from, to, a, b);
    if (!hit) continue;
    let s = a.s + segmentLength * hit.t;
    if (s >= totalLength) s -= totalLength;
    hits.push({ s, point: hit.point, distance: gap(hit.point, midpoint) });
  }

  let progress: number;
  if (hits.length > 0) {
    // Adjacent resampled segments both report a hit at a shared vertex; fold
    // those into one location before deciding whether the gate is ambiguous.
    const merged: typeof hits = [];
    for (const hit of hits) {
      if (merged.some((other) => Math.abs(wrapDelta(hit.s, other.s, totalLength)) < spacing * 2)) continue;
      merged.push(hit);
    }
    let best = merged[0]!;
    for (const hit of merged) if (hit.distance < best.distance) best = hit;
    progress = best.s;
    if (merged.length > 1) warnings.push(`赛段 ${gate.id} 与中心线有 ${merged.length} 处相交，进度取最近中点的一处`);
  } else {
    progress = projectOnLine(points, totalLength, midpoint).s;
    warnings.push(`赛段 ${gate.id} 没有穿过中心线，进度按最近点估算`);
  }
  const tangent = pointAt(points, totalLength, progress).tangent;

  // cross(to - from, tangent) > 0 means a car moving along the tangent crosses
  // from the left side of the gate to its right side, i.e. direction +1.
  if (cross(sub(to, from), tangent) < 0) {
    [from, to] = [to, from];
  }
  return {
    id: gate.id,
    from,
    to,
    midpoint,
    length: gap(from, to),
    progress,
    tangent,
  };
}

/**
 * Validate the raw track and resample it. Throws when the input cannot be
 * measured; soft problems (a gate that misses the centre line) become warnings.
 */
export function measureTrack(data: TrackData, options: MeasureOptions = {}): MeasuredTrack {
  const spacing = options.spacing ?? DEFAULT_SPACING;
  const locateDistance = options.locateDistance ?? Math.max(DEFAULT_LOCATE_DISTANCE, spacing * 4);
  if (!(spacing > 0)) throw new RangeError('spacing must be positive');
  if (!(locateDistance > 0)) throw new RangeError('locateDistance must be positive');

  const raw = cleanClosedLine(data.centreLine);
  if (raw.length < 3) throw new TrackGeometryError('中心线至少需要三个不重复的点');
  const unit = data.unit ?? 'units';
  const warnings: string[] = [];
  // A centre line is always treated as a closed loop: the last point connects
  // back to the first. A large gap there is more likely a mistyped file than a
  // real straight, so say so instead of silently measuring a fake segment.
  if (gap(raw[raw.length - 1]!, raw[0]!) > Math.max(spacing * 20, 50)) {
    warnings.push(`中心线首尾相距 ${gap(raw[raw.length - 1]!, raw[0]!).toFixed(1)} ${unit}，已按闭合赛道补上此段，请核对数据`);
  }

  const oriented = orientWithSectors(raw, data.sectors, spacing, warnings);
  const resampled = resampleClosed(oriented.raw, spacing);
  if (resampled.totalLength < spacing * 3) throw new TrackGeometryError('中心线过短，无法测量');

  const startMid = gateMidpoint(data.startFinish);
  const points = rotateToProgressOrigin(resampled.points, resampled.totalLength, startMid);
  const totalLength = resampled.totalLength;

  const startFinish = measureGate({ id: 'START', ...data.startFinish }, points, totalLength, spacing, warnings);
  const sectors = data.sectors.map((gate) => measureGate(gate, points, totalLength, spacing, warnings));

  if (sectors.length > 1) {
    let ascending = true;
    for (let i = 1; i < sectors.length; i += 1) {
      if (wrapDelta(sectors[i]!.progress, sectors[i - 1]!.progress, totalLength) <= 0) ascending = false;
    }
    if (!ascending) warnings.push('赛段线在赛道进度上不是顺序递增，请核对摆放顺序');
  }

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const point of points) {
    if (point.x < minX) minX = point.x;
    if (point.y < minY) minY = point.y;
    if (point.x > maxX) maxX = point.x;
    if (point.y > maxY) maxY = point.y;
  }

  return {
    data,
    unit,
    points,
    totalLength,
    spacing,
    locateDistance,
    startFinish,
    sectors,
    warnings,
    bounds: { minX, minY, maxX, maxY },
    reversedCentreLine: oriented.reversed,
  };
}

/** Interpolated position at progress, for rendering and tests. */
export function positionAtProgress(track: MeasuredTrack, s: number): { x: number; y: number; tangent: Vec2 } {
  return pointAt(track.points, track.totalLength, s);
}
