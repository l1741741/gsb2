import type { PlatformId } from './types.ts';
import type { PlatformTrack, PlatformPose } from './platforms.ts';

export const COLLISION_EPSILON = 1e-9;
const SOLVE_ITERATIONS = 60;

/** A body's edges as functions of time inside one fixed step. */
export interface BodyStepPath {
  width: number;
  height: number;
  leftAt(time: number): number;
  /** Bottom edge; screen coordinates grow downward. */
  bottomAt(time: number): number;
}

function standingOver(track: PlatformTrack, left: number, width: number, time: number): boolean {
  const pose = track.poseAt(time);
  return left + width > pose.x + COLLISION_EPSILON && left < pose.x + pose.width - COLLISION_EPSILON;
}

/** Character bottom minus platform top; negative means the bottom is above. */
function gapAt(track: PlatformTrack, path: BodyStepPath, time: number): number {
  return path.bottomAt(time) - track.poseAt(time).y;
}

/**
 * Step endpoints plus every platform motion-segment boundary inside the step.
 * The platform top is linear on each piece; the body bottom is quadratic under
 * gravity, so the root of the relative gap is solved per piece with bisection
 * rather than by assuming a straight chord across the whole step.
 */
function gapKnots(track: PlatformTrack, t0: number, t1: number): number[] {
  const knots = [t0];
  for (const start of track.segmentStartTimes) {
    if (start > t0 + COLLISION_EPSILON && start < t1 - COLLISION_EPSILON) knots.push(start);
  }
  knots.push(t1);
  return knots;
}

/**
 * Finds a time in [low, high] where the gap crosses zero given that the gap is
 * negative at `low` and positive at `high` (or vice versa). Bisection is used
 * because the body term is quadratic; 60 halvings take a float to its limit.
 */
function solveCrossing(
  track: PlatformTrack,
  path: BodyStepPath,
  low: number,
  high: number,
  gapLow: number,
  gapHigh: number,
): number {
  let a = low;
  let b = high;
  let ga = gapLow;
  const increasing = gapHigh > ga;
  for (let i = 0; i < SOLVE_ITERATIONS; i += 1) {
    const mid = (a + b) / 2;
    if (mid === a || mid === b) break;
    const gm = gapAt(track, path, mid);
    if (gm === 0) return mid;
    if ((gm > 0) === increasing) {
      b = mid;
    } else {
      a = mid;
      ga = gm;
    }
  }
  return (a + b) / 2;
}

export interface LandingCandidate {
  platformId: PlatformId;
  /** Exact contact time inside [t0, t1]. */
  time: number;
  /** Platform top edge at contact. */
  top: number;
  pose: PlatformPose;
}

/**
 * One-way landing: the body bottom must start above (or exactly on) the
 * platform top and then move below it relative to the moving platform. A body
 * that starts below the top is never captured here; that upward pass is
 * reported by `solvePassUp` instead, so rising through a board never locks the
 * character onto it.
 */
export function solveLanding(
  track: PlatformTrack,
  path: BodyStepPath,
  t0: number,
  t1: number,
): LandingCandidate | null {
  const knots = gapKnots(track, t0, t1);
  let previousTime = knots[0]!;
  let previousGap = gapAt(track, path, previousTime);
  if (previousGap > COLLISION_EPSILON) return null;

  for (let i = 1; i < knots.length; i += 1) {
    const nextTime = knots[i]!;
    const nextGap = gapAt(track, path, nextTime);
    if (previousGap <= COLLISION_EPSILON && nextGap > COLLISION_EPSILON) {
      const time = Math.min(Math.max(
        solveCrossing(track, path, previousTime, nextTime, previousGap, nextGap), t0), t1,
      );
      if (!standingOver(track, path.leftAt(time), path.width, time)) return null;
      const pose = track.poseAt(time);
      return { platformId: track.id, time, top: pose.y, pose };
    }
    previousTime = nextTime;
    previousGap = nextGap;
  }
  return null;
}

export interface PassUpCandidate {
  platformId: PlatformId;
  time: number;
  pose: PlatformPose;
}

/**
 * The mirror case: the body starts below the platform top and emerges above
 * it. Reported for diagnostics only; it must never lock the character to the
 * platform.
 */
export function solvePassUp(
  track: PlatformTrack,
  path: BodyStepPath,
  t0: number,
  t1: number,
): PassUpCandidate | null {
  const knots = gapKnots(track, t0, t1);
  let previousTime = knots[0]!;
  let previousGap = gapAt(track, path, previousTime);
  if (previousGap <= COLLISION_EPSILON) return null;

  for (let i = 1; i < knots.length; i += 1) {
    const nextTime = knots[i]!;
    const nextGap = gapAt(track, path, nextTime);
    if (previousGap > COLLISION_EPSILON && nextGap <= COLLISION_EPSILON) {
      const time = Math.min(Math.max(
        solveCrossing(track, path, previousTime, nextTime, previousGap, nextGap), t0), t1,
      );
      if (!standingOver(track, path.leftAt(time), path.width, time)) return null;
      return { platformId: track.id, time, pose: track.poseAt(time) };
    }
    previousTime = nextTime;
    previousGap = nextGap;
  }
  return null;
}

/**
 * Stable choice when corners touch several candidates in one step: earliest
 * contact, then the higher top edge, then the lexicographically smaller id.
 * The result never depends on platform declaration order.
 */
export function chooseLanding(candidates: readonly LandingCandidate[]): LandingCandidate | null {
  if (candidates.length === 0) return null;
  return candidates.reduce((best, candidate) => {
    if (candidate.time < best.time - COLLISION_EPSILON) return candidate;
    if (Math.abs(candidate.time - best.time) > COLLISION_EPSILON) return best;
    if (candidate.top < best.top - COLLISION_EPSILON) return candidate;
    if (Math.abs(candidate.top - best.top) > COLLISION_EPSILON) return best;
    return candidate.platformId < best.platformId ? candidate : best;
  });
}

/** Whether the body still overlaps the platform's horizontal span. */
export function overlapsSpan(track: PlatformTrack, left: number, width: number, time: number): boolean {
  return standingOver(track, left, width, time);
}
