/**
 * Sample matcher: places recorded car positions on track progress.
 *
 * A sample is never matched by raw nearest point alone. It is matched inside a
 * progress window sized by how far the car could have moved since the previous
 * sample. Parallel straights, a hairpin running beside itself, or a crossover
 * are far apart in progress, so they cannot capture the sample.
 *
 * A car that leaves the track (pit lane, grass) still gets a parallel
 * projection so progress keeps up, but the sample is reported off track. A
 * progress change that cannot be reconciled with the distance moved is a
 * reacquire: kept for the trajectory display, but fatal for fair timing.
 */

import type { LapInput, TrackSample, Vec2 } from './track.js';
import type { MeasuredTrack, Projection } from './model.js';
import { projectOnLine, wrapDelta, wrapProgress } from './model.js';
import { distance } from './geometry.js';
import type { MatchedSample } from './types.js';

export type SampleStatus = 'matched' | 'off-track' | 'reacquired';
export type { MatchedSample } from './types.js';

export interface MatchOptions {
  /** Perpendicular distance beyond which a sample counts as off track. */
  readonly locateDistance?: number;
  /** Progress advance may exceed movement by at most this factor. */
  readonly advanceFactor?: number;
  /** Extra progress allowance per sample, in track units. */
  readonly advanceSlack?: number;
  /**
   * Highest speed the matcher believes a car can reach, in track units per
   * second. The progress window never exceeds what that speed could cover in
   * the time between samples, so a teleport cannot open an unbounded window.
   */
  readonly maxSpeed?: number;
}

export interface MatchResult {
  readonly samples: readonly MatchedSample[];
  readonly anchorIndex: number;
  readonly anchorProgress: number;
  readonly reacquires: number;
  readonly matchedFraction: number;
}

export interface ResolvedMatchOptions {
  readonly locateDistance: number;
  readonly advanceFactor: number;
  readonly advanceSlack: number;
  readonly maxSpeed: number;
}

/**
 * Progress may not grow faster than the car physically moves. A straight-line
 * movement can never gain more progress than its length, so the factor only
 * absorbs recording noise and low sample rates; 1.5 + 3 units is already
 * generous. Cutting a chicane or crossing the infield breaks this rule.
 */
const DEFAULT_ADVANCE_FACTOR = 1.5;
const DEFAULT_ADVANCE_SLACK = 3;
/** 80 m/s is ~290 km/h: no kart or production car on a club track exceeds it. */
const DEFAULT_MAX_SPEED = 80;
/** Connections needed before a global reacquire is attempted. */
const REACQUIRE_AFTER = 2;
/** Movement below this counts as stopped when sizing the progress window. */
const MIN_MOVEMENT = 0.05;

export function resolveMatchOptions(track: MeasuredTrack, options: MatchOptions = {}): ResolvedMatchOptions {
  return {
    locateDistance: options.locateDistance ?? track.locateDistance,
    advanceFactor: options.advanceFactor ?? DEFAULT_ADVANCE_FACTOR,
    advanceSlack: options.advanceSlack ?? DEFAULT_ADVANCE_SLACK,
    maxSpeed: options.maxSpeed ?? DEFAULT_MAX_SPEED,
  };
}

interface Window {
  readonly minDelta: number;
  readonly maxDelta: number;
}

/**
 * The window is the smaller of what the observed movement or the elapsed time
 * allows. Without the time bound, one teleported sample would blow the window
 * open and let a point on a parallel leg qualify.
 */
function windowFor(movement: number, dtMs: number, options: ResolvedMatchOptions): Window {
  const moving = Math.max(movement, MIN_MOVEMENT);
  const timed = Math.max(0, dtMs) / 1000 * options.maxSpeed;
  const forward = Math.min(moving * options.advanceFactor, timed) + options.advanceSlack;
  const backward = Math.min(Math.max(moving * 1.5, 3), Math.max(timed, 3)) + 2;
  return { minDelta: -backward, maxDelta: forward };
}

function backwardWindowFor(movement: number, dtMs: number, options: ResolvedMatchOptions): Window {
  const forwardWindow = windowFor(movement, dtMs, options);
  return { minDelta: -forwardWindow.maxDelta, maxDelta: -forwardWindow.minDelta };
}

interface Candidate {
  readonly projection: Projection;
  readonly delta: number;
}

function projectSegment(point: Vec2, a: Vec2, b: Vec2): { t: number; distance: number; point: Vec2 } {
  const abx = b.x - a.x;
  const aby = b.y - a.y;
  const lengthSq = abx * abx + aby * aby;
  const raw = lengthSq === 0 ? 0 : ((point.x - a.x) * abx + (point.y - a.y) * aby) / lengthSq;
  const t = Math.max(0, Math.min(1, raw));
  const px = a.x + abx * t;
  const py = a.y + aby * t;
  return { t, point: { x: px, y: py }, distance: Math.hypot(point.x - px, point.y - py) };
}

/**
 * Best projection whose progress lies in [centre + minDelta, centre + maxDelta].
 * Both the projection distance and the progress delta matter: a parallel leg
 * may be closer in space but is rejected for being far in progress.
 */
export function projectInWindow(
  track: MeasuredTrack,
  point: Vec2,
  centreU: number,
  window: Window,
): Candidate | null {
  const total = track.totalLength;
  const centred = wrapProgress(centreU, total);
  const maxDelta = Math.min(window.maxDelta, total / 2);
  const minDelta = Math.max(window.minDelta, -total / 2);
  let best: Candidate | null = null;
  let bestScore = Infinity;
  for (let i = 0; i < track.points.length; i += 1) {
    const a = track.points[i]!;
    const b = track.points[(i + 1) % track.points.length]!;
    const segmentLength = distance(a, b);
    if (segmentLength < 1e-9) continue;
    const projection = projectSegment(point, a, b);
    let s = a.s + segmentLength * projection.t;
    if (s >= total) s -= total;
    const delta = wrapDelta(s, centred, total);
    if (delta < minDelta || delta > maxDelta) continue;
    const score = projection.distance + Math.abs(delta) * 1e-6;
    if (score < bestScore) {
      bestScore = score;
      best = { projection: { ...projection, s, index: i }, delta };
    }
  }
  return best;
}

/** Nearest projection anywhere on the loop, used for anchors and reacquires. */
export function projectGlobal(track: MeasuredTrack, point: Vec2): Projection {
  return projectOnLine(track.points, track.totalLength, point);
}

interface Anchors {
  readonly index: number;
  readonly candidates: readonly { s: number; distance: number }[];
}

/**
 * The anchor is the sample closest to the centre line, plus every distinct
 * projection of it. Starting from all of them and keeping the best-fitting
 * trace resolves a start on a crossover or hairpin.
 */
function findAnchors(track: MeasuredTrack, samples: readonly TrackSample[], options: ResolvedMatchOptions): Anchors {
  let bestIndex = 0;
  let bestDistance = Infinity;
  for (let i = 0; i < samples.length; i += 1) {
    const projection = projectGlobal(track, samples[i]!);
    if (projection.distance < bestDistance) {
      bestDistance = projection.distance;
      bestIndex = i;
    }
  }
  if (bestDistance > options.locateDistance) return { index: bestIndex, candidates: [] };

  const point = samples[bestIndex]!;
  const clusterDistance = Math.max(track.spacing * 4, 3);
  const candidates: { s: number; distance: number }[] = [];
  for (let i = 0; i < track.points.length; i += 1) {
    const a = track.points[i]!;
    const b = track.points[(i + 1) % track.points.length]!;
    const segmentLength = distance(a, b);
    if (segmentLength < 1e-9) continue;
    const projection = projectSegment(point, a, b);
    if (projection.distance > options.locateDistance) continue;
    let s = a.s + segmentLength * projection.t;
    if (s >= track.totalLength) s -= track.totalLength;
    if (candidates.some((candidate) => Math.abs(wrapDelta(candidate.s, s, track.totalLength)) < clusterDistance)) continue;
    candidates.push({ s, distance: projection.distance });
  }
  candidates.sort((a, b) => a.distance - b.distance);
  return { index: bestIndex, candidates: candidates.slice(0, 4) };
}

function buildSample(
  sample: TrackSample,
  index: number,
  s: number,
  u: number,
  projectionDistance: number,
  status: SampleStatus,
  note: string | null,
): MatchedSample {
  return { index, t: sample.t, x: sample.x, y: sample.y, s, u, distance: projectionDistance, status, note };
}

function unplaceable(sample: TrackSample, index: number, nearest: Projection, options: ResolvedMatchOptions, track: MeasuredTrack): MatchedSample {
  return {
    index,
    t: sample.t,
    x: sample.x,
    y: sample.y,
    s: null,
    u: null,
    distance: null,
    status: 'off-track',
    note: nearest.distance > options.locateDistance
      ? `偏离中心线 ${nearest.distance.toFixed(1)} ${track.unit}`
      : '进度窗口内无匹配（疑似绕行或采样缺段）',
  };
}

interface Trace {
  readonly samples: MatchedSample[];
  readonly reacquires: number;
}

interface Step {
  readonly sample: MatchedSample;
  readonly nextU: number;
  readonly reacquired: boolean;
  readonly clean: boolean;
}

function stepForward(
  track: MeasuredTrack,
  sample: TrackSample,
  index: number,
  previousU: number,
  movement: number,
  dtMs: number,
  options: ResolvedMatchOptions,
  badRun: number,
): Step {
  const window = windowFor(movement, dtMs, options);
  const candidate = projectInWindow(track, sample, previousU, window);
  const nearest = projectGlobal(track, sample);
  if (candidate) {
    const nextU = previousU + candidate.delta;
    const onTrack = candidate.projection.distance <= options.locateDistance;
    if (onTrack) {
      const plausible = candidate.delta <= window.maxDelta && candidate.delta >= window.minDelta;
      if (plausible) {
        return {
          sample: buildSample(sample, index, candidate.projection.s, nextU, candidate.projection.distance, 'matched', null),
          nextU,
          reacquired: false,
          clean: true,
        };
      }
      return {
        sample: buildSample(
          sample, index, candidate.projection.s, nextU, candidate.projection.distance, 'reacquired',
          `进度推进 ${candidate.delta.toFixed(1)} ${track.unit}，位移只有 ${movement.toFixed(1)} ${track.unit}，疑似抄近道`,
        ),
        nextU,
        reacquired: true,
        clean: false,
      };
    }
    // Off track: keep the parallel progress so the car can rejoin nearby.
    return {
      sample: buildSample(
        sample, index, candidate.projection.s, nextU, candidate.projection.distance, 'off-track',
        `偏离中心线 ${candidate.projection.distance.toFixed(1)} ${track.unit}`,
      ),
      nextU,
      reacquired: false,
      clean: false,
    };
  }

  if (badRun >= REACQUIRE_AFTER && nearest.distance <= options.locateDistance) {
    const nextU = previousU + wrapDelta(nearest.s, wrapProgress(previousU, track.totalLength), track.totalLength);
    return {
      sample: buildSample(sample, index, nearest.s, nextU, nearest.distance, 'reacquired', '轨迹断裂后重新接上，进度不连续'),
      nextU,
      reacquired: true,
      clean: false,
    };
  }
  return { sample: unplaceable(sample, index, nearest, options, track), nextU: previousU, reacquired: false, clean: false };
}

function traceFromAnchor(
  track: MeasuredTrack,
  input: readonly TrackSample[],
  anchorIndex: number,
  anchorS: number,
  options: ResolvedMatchOptions,
): Trace {
  const samples: MatchedSample[] = input.map((sample, index) => ({
    index,
    t: sample.t,
    x: sample.x,
    y: sample.y,
    s: null,
    u: null,
    distance: null,
    status: 'off-track',
    note: '无法可靠定位',
  }));
  const anchorNearest = projectGlobal(track, input[anchorIndex]!);
  samples[anchorIndex] = buildSample(input[anchorIndex]!, anchorIndex, anchorS, anchorS, anchorNearest.distance, 'matched', null);
  let reacquires = 0;

  let previousU = anchorS;
  let badRun = 0;
  for (let i = anchorIndex + 1; i < input.length; i += 1) {
    const dtMs = input[i]!.t - input[i - 1]!.t;
    const step = stepForward(track, input[i]!, i, previousU, distance(input[i - 1]!, input[i]!), dtMs, options, badRun);
    samples[i] = step.sample;
    previousU = step.nextU;
    if (step.reacquired) reacquires += 1;
    badRun = step.clean ? 0 : badRun + 1;
  }

  // Walk backwards. Time decreases, so a normal lap appears as a negative delta
  // when stepping towards earlier samples.
  let nextU = anchorS;
  badRun = 0;
  for (let i = anchorIndex - 1; i >= 0; i -= 1) {
    const sample = input[i]!;
    const movement = distance(sample, input[i + 1]!);
    const window = backwardWindowFor(movement, input[i + 1]!.t - sample.t, options);
    const candidate = projectInWindow(track, sample, nextU, window);
    const nearest = projectGlobal(track, sample);
    if (candidate) {
      const next = nextU + candidate.delta;
      const onTrack = candidate.projection.distance <= options.locateDistance;
      samples[i] = buildSample(
        sample, i, candidate.projection.s, next, candidate.projection.distance,
        onTrack ? 'matched' : 'off-track',
        onTrack ? null : `偏离中心线 ${candidate.projection.distance.toFixed(1)} ${track.unit}`,
      );
      nextU = next;
      badRun = onTrack ? 0 : badRun + 1;
    } else if (badRun >= REACQUIRE_AFTER && nearest.distance <= options.locateDistance) {
      const next = nextU + wrapDelta(nearest.s, wrapProgress(nextU, track.totalLength), track.totalLength);
      samples[i] = buildSample(sample, i, nearest.s, next, nearest.distance, 'reacquired', '轨迹断裂后重新接上，进度不连续');
      nextU = next;
      badRun = 0;
      reacquires += 1;
    } else {
      samples[i] = unplaceable(sample, i, nearest, options, track);
      badRun += 1;
    }
  }

  return { samples, reacquires };
}

function scoreTrace(trace: Trace): number {
  let distanceSum = 0;
  let matched = 0;
  let offTrack = 0;
  for (const sample of trace.samples) {
    if (sample.status === 'matched') {
      distanceSum += sample.distance ?? 0;
      matched += 1;
    } else if (sample.status === 'off-track') {
      offTrack += 1;
    }
  }
  const average = matched > 0 ? distanceSum / matched : Infinity;
  return average + offTrack * 0.5 + trace.reacquires * 80;
}

export function matchSamples(track: MeasuredTrack, lap: LapInput, options: MatchOptions = {}): MatchResult {
  const resolved = resolveMatchOptions(track, options);
  if (lap.samples.length < 2) throw new Error(`圈 ${lap.id} 至少需要两个采样点`);
  const anchors = findAnchors(track, lap.samples, resolved);
  if (anchors.candidates.length === 0) {
    return {
      samples: lap.samples.map((sample, index) => ({
        index,
        t: sample.t,
        x: sample.x,
        y: sample.y,
        s: null,
        u: null,
        distance: null,
        status: 'off-track' as const,
        note: '离中心线过远，无法定位',
      })),
      anchorIndex: anchors.index,
      anchorProgress: 0,
      reacquires: 0,
      matchedFraction: 0,
    };
  }
  let best: Trace | null = null;
  let bestScore = Infinity;
  let bestAnchor = anchors.candidates[0]!;
  for (const candidate of anchors.candidates) {
    const trace = traceFromAnchor(track, lap.samples, anchors.index, candidate.s, resolved);
    const score = scoreTrace(trace);
    if (score < bestScore) {
      bestScore = score;
      best = trace;
      bestAnchor = candidate;
    }
  }
  if (!best) throw new Error('无法建立轨迹');
  const matched = best.samples.filter((sample) => sample.status === 'matched').length;
  return {
    samples: best.samples,
    anchorIndex: anchors.index,
    anchorProgress: bestAnchor.s,
    reacquires: best.reacquires,
    matchedFraction: matched / best.samples.length,
  };
}

/** Unwrapped progress at an arbitrary time, interpolated between samples. */
export function unwrappedProgressAt(samples: readonly MatchedSample[], time: number): number | null {
  if (samples.length === 0) return null;
  if (time < samples[0]!.t || time > samples[samples.length - 1]!.t) return null;
  for (let i = 0; i < samples.length - 1; i += 1) {
    const a = samples[i]!;
    const b = samples[i + 1]!;
    if (time < a.t || time > b.t) continue;
    if (a.u === null && b.u === null) return null;
    if (a.u === null) return time === b.t ? b.u : null;
    if (b.u === null) return time === a.t ? a.u : null;
    if (a.status === 'reacquired' || b.status === 'reacquired') return time === a.t ? a.u : b.u;
    const ratio = b.t === a.t ? 0 : (time - a.t) / (b.t - a.t);
    return a.u! + (b.u! - a.u!) * ratio;
  }
  const last = samples[samples.length - 1]!;
  return last.t === time ? last.u : null;
}

/** Raw recorded position at a time, interpolated between samples. */
export function rawPositionAt(samples: readonly TrackSample[], time: number): Vec2 | null {
  if (samples.length === 0) return null;
  if (time < samples[0]!.t || time > samples[samples.length - 1]!.t) return null;
  for (let i = 0; i < samples.length - 1; i += 1) {
    const a = samples[i]!;
    const b = samples[i + 1]!;
    if (time < a.t || time > b.t) continue;
    const ratio = b.t === a.t ? 0 : (time - a.t) / (b.t - a.t);
    return { x: a.x + (b.x - a.x) * ratio, y: a.y + (b.y - a.y) * ratio };
  }
  const last = samples[samples.length - 1]!;
  return { x: last.x, y: last.y };
}
