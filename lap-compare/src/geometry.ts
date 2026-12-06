/**
 * Geometry primitives shared by the track model and the lap matcher.
 *
 * Everything here is plain 2D vector maths in the track's own coordinates. No
 * canvas, DOM or file APIs: the unit tests run these directly under Node.
 */

import type { Vec2 } from './track.js';

export function add(a: Vec2, b: Vec2): Vec2 {
  return { x: a.x + b.x, y: a.y + b.y };
}

export function sub(a: Vec2, b: Vec2): Vec2 {
  return { x: a.x - b.x, y: a.y - b.y };
}

export function scale(a: Vec2, factor: number): Vec2 {
  return { x: a.x * factor, y: a.y * factor };
}

export function dot(a: Vec2, b: Vec2): number {
  return a.x * b.x + a.y * b.y;
}

export function cross(a: Vec2, b: Vec2): number {
  return a.x * b.y - a.y * b.x;
}

export function length(a: Vec2): number {
  return Math.hypot(a.x, a.y);
}

export function distance(a: Vec2, b: Vec2): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

export function normalise(a: Vec2): Vec2 {
  const len = length(a);
  return len === 0 ? { x: 0, y: 0 } : { x: a.x / len, y: a.y / len };
}

/** Left-hand perpendicular, used to offset a centre line sideways. */
export function perpendicular(a: Vec2): Vec2 {
  return { x: -a.y, y: a.x };
}

/** Point on segment a->b closest to p, plus the clamped parameter. */
export function closestPointOnSegment(p: Vec2, a: Vec2, b: Vec2): { point: Vec2; t: number; distance: number } {
  const ab = sub(b, a);
  const lengthSq = dot(ab, ab);
  const raw = lengthSq === 0 ? 0 : dot(sub(p, a), ab) / lengthSq;
  const t = Math.max(0, Math.min(1, raw));
  const point = add(a, scale(ab, t));
  return { point, t, distance: distance(p, point) };
}

/**
 * Where two segments meet, if they do at all. Returns the parameters along each
 * segment and the crossing sign of `to - from` against the other direction.
 * Parallel or collinear segments return null: they have no single crossing
 * instant, so they cannot time a gate reliably.
 */
export function segmentIntersection(
  a: Vec2,
  b: Vec2,
  c: Vec2,
  d: Vec2,
): { t: number; u: number; point: Vec2 } | null {
  const r = sub(b, a);
  const s = sub(d, c);
  const denominator = cross(r, s);
  if (Math.abs(denominator) < 1e-12) return null;
  const cMinusA = sub(c, a);
  const t = cross(cMinusA, s) / denominator;
  const u = cross(cMinusA, r) / denominator;
  if (t < 0 || t > 1 || u < 0 || u > 1) return null;
  return { t, u, point: add(a, scale(r, t)) };
}

/** Signed distance of point p from the oriented line through a->b. */
export function signedSide(p: Vec2, a: Vec2, b: Vec2): number {
  return cross(sub(b, a), sub(p, a));
}

/** Segment intersection between a moving car segment and a gate segment. */
export interface GateCrossing {
  /** Progress parameter along the car segment, 0..1. */
  readonly pathT: number;
  /** Parameter along the gate, 0..1; 0 is the gate's `from` end. */
  readonly gateT: number;
  readonly point: Vec2;
  /** +1 when the car crosses from the gate's left side to its right side. */
  readonly direction: 1 | -1;
}

export function crossingOf(carFrom: Vec2, carTo: Vec2, gateFrom: Vec2, gateTo: Vec2): GateCrossing | null {
  const hit = segmentIntersection(carFrom, carTo, gateFrom, gateTo);
  if (!hit) return null;
  const sideFrom = signedSide(gateFrom, gateTo, carFrom);
  const sideTo = signedSide(gateFrom, gateTo, carTo);
  if (sideFrom === 0 && sideTo === 0) return null;
  return {
    pathT: hit.t,
    gateT: hit.u,
    point: hit.point,
    direction: sideFrom < sideTo ? 1 : -1,
  };
}
