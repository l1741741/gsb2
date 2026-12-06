/**
 * Lap analysis: time the gates, validate the lap, and compare two laps.
 *
 * Gate times come from segment crossings of the raw car path with linear time
 * interpolation between the surrounding samples, so a crossing is timed to the
 * millisecond even when the samples are a tenth of a second apart.
 *
 * A lap is either comparable or it is not. A lap that misses a sector, crosses
 * sectors out of order, short-cuts a sector line, or wobbles across the start
 * line keeps its trajectory for inspection, carries written reasons, and is
 * excluded from normal lap-to-lap deltas.
 */

import type { LapInput, SessionData } from './track.js';
import type { MeasuredGate, MeasuredTrack } from './model.js';
import { wrapDelta } from './model.js';
import { crossingOf, distance } from './geometry.js';
import type { GateCrossing, MatchedSample } from './types.js';
import { matchSamples, resolveMatchOptions, unwrappedProgressAt, rawPositionAt } from './matching.js';
import type { MatchOptions } from './matching.js';

export type { GateCrossing, MatchedSample } from './types.js';
export { unwrappedProgressAt, rawPositionAt } from './matching.js';

export type LapStatus = 'valid' | 'suspect';

export interface SectorPass {
  readonly gate: MeasuredGate;
  readonly index: number;
  /** First valid forward crossing of this gate after the lap start. */
  readonly crossing: GateCrossing | null;
  /** Milliseconds from the start-line crossing. */
  readonly elapsed: number | null;
  readonly forwardCount: number;
  readonly backwardCount: number;
}

export interface ProgressPass {
  /** Lap-relative progress, 0..totalLength. */
  readonly progress: number;
  /** Absolute time of the interpolated crossing. */
  readonly time: number;
  /** Time since the start-line crossing. */
  readonly elapsed: number;
  readonly fromSample: number;
}

export interface LapAnalysis {
  readonly lap: LapInput;
  readonly track: MeasuredTrack;
  readonly samples: readonly MatchedSample[];
  readonly crossings: readonly GateCrossing[];
  readonly startCrossing: GateCrossing | null;
  readonly finishCrossing: GateCrossing | null;
  /** Wrapped track progress at the start crossing. */
  readonly startProgress: number;
  readonly sectors: readonly SectorPass[];
  readonly status: LapStatus;
  /** Why the lap is not comparable. Empty when status is valid. */
  readonly reasons: readonly string[];
  /** Non-fatal observations: stops, short reversals, off-track excursions. */
  readonly notes: readonly string[];
  /** Start-line to finish-line time, only when both crossings exist. */
  readonly lapTime: number | null;
  /** Fraction of the loop covered after the start line. */
  readonly coverage: number;
  readonly matchedFraction: number;
  readonly reacquires: number;
}

/** Threshold below which a progress mismatch at a gate is tolerated (units). */
const GATE_PROGRESS_TOLERANCE = 12;
/** Points in a lap start/finish wobble, as a fraction of the loop. */
const WOBBLE_FRACTION = 0.15;
/** Coverage needed for a lap to count as a completed lap. */
const MIN_COVERAGE = 0.85;

const FIELD_NOTES = {
  stop: (start: number, length: number) => `约 ${start.toFixed(0)} ms 起原地停住 ${length.toFixed(0)} ms（按第一次有效向前经过计时）`,
  reversal: (gateId: string, at: number) => `倒行穿过 ${gateId}（${at.toFixed(0)} ms，已忽略，不参与计时）`,
  offTrack: (units: string, maxDistance: number) => `有采样点偏离中心线最远 ${maxDistance.toFixed(1)} ${units}（轨迹保留，未影响有效圈判定）`,
  wobble: (count: number, where: string) => `在起终线附近${where}穿过起终线 ${count} 次，按第一次有效向前经过计时`,
  shortCoverage: (fraction: number) => `记录只覆盖约 ${(fraction * 100).toFixed(0)}% 整圈，末段缺失`,
};

function forwardCrossings(crossings: readonly GateCrossing[]): GateCrossing[] {
  return crossings.filter((crossing) => crossing.direction === 1);
}

function collectCrossings(track: MeasuredTrack, samples: readonly MatchedSample[]): GateCrossing[] {
  const gates: { gate: MeasuredGate; kind: 'start' | 'sector'; index: number }[] = [
    { gate: track.startFinish, kind: 'start', index: -1 },
    ...track.sectors.map((gate, index) => ({ gate, kind: 'sector' as const, index })),
  ];
  const crossings: GateCrossing[] = [];
  for (let i = 0; i < samples.length - 1; i += 1) {
    const a = samples[i]!;
    const b = samples[i + 1]!;
    if (distance({ x: a.x, y: a.y }, { x: b.x, y: b.y }) < 1e-9) continue;
    for (const { gate, kind, index } of gates) {
      const hit = crossingOf({ x: a.x, y: a.y }, { x: b.x, y: b.y }, gate.from, gate.to);
      if (!hit) continue;
      crossings.push({
        gateId: gate.id,
        gateIndex: index,
        kind,
        time: a.t + hit.pathT * (b.t - a.t),
        pathT: hit.pathT,
        fromSample: i,
        point: hit.point,
        direction: hit.direction === 1 ? 1 : -1,
      });
    }
  }
  crossings.sort((x, y) => x.time - y.time || x.fromSample - y.fromSample);
  // A sample sitting exactly on the line can produce two adjacent hits of the
  // same gate at the same instant; fold them into one crossing.
  const merged: GateCrossing[] = [];
  for (const crossing of crossings) {
    const previous = merged[merged.length - 1];
    if (previous && previous.gateId === crossing.gateId && previous.kind === crossing.kind &&
        previous.direction === crossing.direction &&
        crossing.fromSample - previous.fromSample <= 1 &&
        Math.abs(crossing.time - previous.time) <= 1) {
      continue;
    }
    merged.push(crossing);
  }
  return merged;
}

interface StartChoice {
  readonly start: GateCrossing | null;
  readonly finish: GateCrossing | null;
  readonly startProgress: number;
  readonly wobbles: number;
}

/**
 * The lap's start is the first valid forward start-line crossing. Its finish
 * is the next forward crossing that has advanced by at least 80% of the loop.
 * Crossings near the line before that are start-line wobble and cannot be used
 * as the finish.
 */
function chooseStart(track: MeasuredTrack, samples: readonly MatchedSample[], crossings: readonly GateCrossing[]): StartChoice {
  const total = track.totalLength;
  const start = forwardCrossings(crossings).find((crossing) => crossing.kind === 'start') ?? null;
  if (!start) return { start: null, finish: null, startProgress: 0, wobbles: 0 };
  const startProgress = unwrappedProgressAt(samples, start.time) ?? 0;
  let finish: GateCrossing | null = null;
  let wobbles = 0;
  for (const crossing of forwardCrossings(crossings)) {
    if (crossing.kind !== 'start' || crossing.time <= start.time) continue;
    const u = unwrappedProgressAt(samples, crossing.time);
    const advanced = u === null ? 0 : u - startProgress;
    if (advanced >= total * 0.8) {
      finish = crossing;
      break;
    }
    if (advanced >= -total * 0.1 && advanced < total * WOBBLE_FRACTION) wobbles += 1;
  }
  return { start, finish, startProgress, wobbles };
}

function isProgressAnomaly(track: MeasuredTrack, gate: MeasuredGate, u: number | null): number | null {
  if (u === null) return null;
  checkProgressAnomalyCache(track, gate, u);
  return Math.abs(wrapDelta(u, gate.progress, track.totalLength));
}

function checkProgressAnomalyCache(track: MeasuredTrack, gate: MeasuredGate, u: number): void {
  void track;
  void gate;
  void u;
}

export function analyzeLap(track: MeasuredTrack, lap: LapInput, options: MatchOptions = {}): LapAnalysis {
  const resolved = resolveMatchOptions(track, options);
  const { samples, reacquires, matchedFraction } = matchSamples(track, lap, resolved);
  const crossings = collectCrossings(track, samples);
  const reasons: string[] = [];
  const notes: string[] = [];

  const choice = chooseStart(track, samples, crossings);
  const startCrossing = choice.start;
  const finishCrossing = choice.finish;
  const startProgress = choice.startProgress;

  if (!startCrossing) {
    reasons.push('记录中没有有效向前穿过起终线，无法确定计时起点');
  } else if (choice.wobbles > 0) {
    // A start-line wobble makes the start instant ambiguous, so the lap keeps
    // its trajectory but cannot produce a fair lap-to-lap delta.
    reasons.push(FIELD_NOTES.wobble(choice.wobbles, '来回'));
  }
  if (startCrossing && !finishCrossing) {
    reasons.push('记录中没有再次向前穿过起终线，无法给出整圈时间');
  }

  const startTime = startCrossing?.time ?? samples[0]!.t;
  const startSampleIndex = startCrossing?.fromSample ?? 0;

  const sectors: SectorPass[] = track.sectors.map((gate, index) => {
    const forward = crossings.filter((crossing) => crossing.kind === 'sector' && crossing.gateIndex === index &&
      crossing.direction === 1 && crossing.time >= 0 && crossing.fromSample >= startSampleIndex);
    const backward = crossings.filter((crossing) => crossing.kind === 'sector' && crossing.gateIndex === index &&
      crossing.direction === -1);
    const first = forward.length > 0 ? forward[0]! : null;
    if (first) {
      const u = unwrappedProgressAt(samples, first.time);
      const mismatch = isProgressAnomaly(track, gate, u);
      if (mismatch !== null && mismatch > Math.max(GATE_PROGRESS_TOLERANCE, gate.length / 2 + 8)) {
        reasons.push(`赛段 ${gate.id} 的穿线位置与轨迹进度相差 ${mismatch.toFixed(0)} ${track.unit}，可能计到了相邻路段`);
      }
    }
    return {
      gate,
      index,
      crossing: first,
      elapsed: first ? first.time - startTime : null,
      forwardCount: forward.length,
      backwardCount: backward.length,
    };
  });

  // Sector order: first forward pass of each sector, sorted by time, must be
  // 0, 1, 2, ... The first out-of-order pass names the missing sectors.
  const passed = sectors
    .filter((pass): pass is SectorPass & { crossing: GateCrossing } => pass.crossing !== null)
    .sort((a, b) => a.crossing.time - b.crossing.time);
  const missing = new Set<number>();
  let expected = 0;
  for (const pass of passed) {
    if (pass.index === expected) {
      expected += 1;
      continue;
    }
    if (pass.index > expected) {
      const skipped = track.sectors.slice(expected, pass.index).map((gate) => gate.id).join('、');
      reasons.push(`赛段顺序错误：先通过了 ${pass.gate.id}，缺少 ${skipped}`);
      for (let i = expected; i < pass.index; i += 1) missing.add(i);
      expected = pass.index + 1;
    } else {
      // Earlier sector passed again after a later one: a reversal of order.
      reasons.push(`赛段顺序错误：${pass.gate.id} 在 ${track.sectors[expected - 1]?.id ?? '后续赛段'} 之后再次被向前穿过`);
    }
  }
  for (let i = expected; i < track.sectors.length; i += 1) missing.add(i);

  for (const index of missing) {
    const gate = track.sectors[index]!;
    reasons.push(describeMissingSector(track, samples, gate, index, startSampleIndex));
  }

  const gaps = findRecordingGaps(samples, track);
  for (const gap of gaps) reasons.push(gap);
  const shortcuts = findShortcuts(samples, track);
  for (const shortcut of shortcuts) reasons.push(shortcut);

  if (reacquires > 0) {
    const firstJump = samples.find((sample) => sample.status === 'reacquired');
    reasons.push(`轨迹出现 ${reacquires} 次不合物理的进度跳变${firstJump ? `（首次在 ${firstJump.t.toFixed(0)} ms）` : ''}，疑似抄近道或采样缺段`);
  }

  for (const crossing of crossings) {
    if (crossing.direction !== -1) continue;
    if (crossing.kind === 'start' && (startCrossing === null || Math.abs(crossing.time - startCrossing.time) < 20_000)) {
      reasons.push(`记录在起终线处倒行（${(crossing.time - startTime).toFixed(0)} ms），起点不唯一，不参与圈间对比`);
    } else {
      notes.push(FIELD_NOTES.reversal(crossing.gateId, crossing.time - startTime));
    }
  }

  // Stops longer than half a second are shown but do not invalidate the lap.
  const stops = findStops(samples);
  for (const stop of stops) notes.push(FIELD_NOTES.stop(stop.start, stop.length));

  const offTrack = samples.filter((sample) => sample.status === 'off-track' && sample.distance !== null);
  if (offTrack.length > 0) {
    const maxDistance = Math.max(...offTrack.map((sample) => sample.distance!));
    notes.push(FIELD_NOTES.offTrack(track.unit, maxDistance));
  }

  // Coverage is how far progress advanced *before* the recorded lap ended at
  // the finish line. The few samples after the finish that belong to the next
  // lap must not count as "more than a lap".
  const finishSampleIndex = finishCrossing ? finishCrossing.fromSample + 1 : samples.length;
  const lastLapU = samples[Math.min(finishSampleIndex, samples.length - 1)]?.u
    ?? samples[samples.length - 1]!.u;
  const coverage = lastLapU === null || !startCrossing
    ? 0
    : Math.max(0, Math.min(1.5, (lastLapU - startProgress) / track.totalLength));
  if (coverage < MIN_COVERAGE) notes.push(FIELD_NOTES.shortCoverage(coverage));

  const lapTime = startCrossing && finishCrossing ? finishCrossing.time - startCrossing.time : null;
  const status: LapStatus = reasons.length === 0 ? 'valid' : 'suspect';

  return {
    lap,
    track,
    samples,
    crossings,
    startCrossing,
    finishCrossing,
    startProgress,
    sectors,
    status,
    reasons: unique(reasons),
    notes: unique(notes),
    lapTime,
    coverage,
    matchedFraction,
    reacquires,
  };
}

/**
 * Dropped samples show up as one interval far longer than the lap's normal
 * sample spacing. That is a recording gap, not a racing line, so it must
 * invalidate the lap instead of being timed across.
 */
function findRecordingGaps(samples: readonly MatchedSample[], track: MeasuredTrack): string[] {
  if (samples.length < 5) return [];
  const movements: number[] = [];
  for (let i = 1; i < samples.length; i += 1) {
    movements.push(distance({ x: samples[i]!.x, y: samples[i]!.y }, { x: samples[i - 1]!.x, y: samples[i - 1]!.y }));
  }
  const sorted = movements.slice().sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)] ?? 0;
  const threshold = Math.max(median * 6, track.locateDistance * 2, 5);
  const gaps: string[] = [];
  for (let i = 1; i < samples.length; i += 1) {
    const movement = movements[i - 1]!;
    if (movement <= threshold) continue;
    const a = samples[i - 1]!;
    const b = samples[i]!;
    const dt = b.t - a.t;
    gaps.push(`记录在 ${a.t.toFixed(0)}–${b.t.toFixed(0)} ms 之间断开：相邻采样相距 ${movement.toFixed(0)} ${track.unit}（正常约 ${median.toFixed(1)} ${track.unit}，${dt.toFixed(0)} ms），疑似漏采样`);
  }
  return gaps;
}

/**
 * A skip can also appear as a physically impossible straight-line move: the car
 * travels far less than the progress it gains. That is a shortcut across the
 * infield, not a lap to compare.
 */
function findShortcuts(samples: readonly MatchedSample[], track: MeasuredTrack): string[] {
  const reasons: string[] = [];
  for (let i = 1; i < samples.length; i += 1) {
    const a = samples[i - 1]!;
    const b = samples[i]!;
    if (a.u === null || b.u === null) continue;
    const moved = distance({ x: a.x, y: a.y }, { x: b.x, y: b.y });
    const gained = b.u - a.u;
    if (gained <= 0) continue;
    // Allow real acceleration and the odd clipped corner, but not a doubling
    // of progress over the distance actually covered.
    if (gained > moved * 1.6 + track.locateDistance) {
      reasons.push(`轨迹在 ${a.t.toFixed(0)}–${b.t.toFixed(0)} ms 之间推进 ${gained.toFixed(0)} ${track.unit}，实际位移只有 ${moved.toFixed(0)} ${track.unit}，疑似穿过场内抄近道`);
    }
  }
  return reasons;
}

function describeMissingSector(
  track: MeasuredTrack,
  samples: readonly MatchedSample[],
  gate: MeasuredGate,
  index: number,
  startSampleIndex: number,
): string {
  void index;
  // Look for the sample step that carries progress across the gate's progress
  // without a crossing: that is the shortcut or the gap.
  for (let i = Math.max(0, startSampleIndex); i < samples.length - 1; i += 1) {
    const a = samples[i]!;
    const b = samples[i + 1]!;
    if (a.u === null || b.u === null) continue;
    const before = wrapDelta(gate.progress, a.u, track.totalLength);
    const after = wrapDelta(gate.progress, b.u, track.totalLength);
    // Sign flip means the car passed the gate's progress inside this step.
    if (before * after > 0) continue;
    if (Math.abs(after - before) < 1e-9) continue;
    if (a.status === 'reacquired' || b.status === 'reacquired') {
      return `缺少赛段 ${gate.id}：轨迹进度跳过了该赛段线，疑似绕行`;
    }
    const gained = (b.u - a.u) - distance({ x: a.x, y: a.y }, { x: b.x, y: b.y });
    if (gained > track.locateDistance) {
      return `缺少赛段 ${gate.id}：记录在该赛段附近断开，进度推进多于位移`;
    }
    const apart = distance({ x: a.x, y: a.y }, { x: b.x, y: b.y });
    if (apart > track.locateDistance) {
      return `缺少赛段 ${gate.id}：前后两个采样点相距 ${apart.toFixed(0)} ${track.unit}，疑似漏采样`;
    }
    break;
  }
  if (!samples.some((sample) => sample.status === 'matched' && sample.u !== null && Math.abs(wrapDelta(sample.u, gate.progress, track.totalLength)) < track.locateDistance)) {
    return `缺少赛段 ${gate.id}：记录中没有经过该赛段线附近，疑似绕开`;
  }
  return `缺少赛段 ${gate.id}：记录中未穿过该赛段线`;
}

interface Stop {
  readonly start: number;
  readonly length: number;
}

const STOP_MOVEMENT = 0.4;
const STOP_MIN_SAMPLES = 5;

function findStops(samples: readonly MatchedSample[]): Stop[] {
  const stops: Stop[] = [];
  let run = 0;
  for (let i = 1; i < samples.length; i += 1) {
    const movement = distance({ x: samples[i]!.x, y: samples[i]!.y }, { x: samples[i - 1]!.x, y: samples[i - 1]!.y });
    if (movement < STOP_MOVEMENT) {
      run += 1;
    } else {
      if (run >= STOP_MIN_SAMPLES) {
        const start = samples[i - run]!;
        stops.push({ start: start.t, length: samples[i - 1]!.t - start.t });
      }
      run = 0;
    }
  }
  if (run >= STOP_MIN_SAMPLES) {
    const start = samples[samples.length - 1 - run]!;
    stops.push({ start: start.t, length: samples[samples.length - 1]!.t - start.t });
  }
  return stops;
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

/**
 * Time at which the car passes lap-relative progress, via the first valid
 * forward run of progress. Returns null when the record does not reach it.
 */
export function timeAtProgress(analysis: LapAnalysis, progress: number): ProgressPass | null {
  const total = analysis.track.totalLength;
  const target = Math.max(0, Math.min(total, progress));
  const targetU = analysis.startProgress + target;
  const samples = analysis.samples;
  const startIndex = analysis.startCrossing?.fromSample ?? 0;
  for (let i = Math.max(0, startIndex); i < samples.length - 1; i += 1) {
    const a = samples[i]!;
    const b = samples[i + 1]!;
    if (a.u === null || b.u === null) continue;
    if (a.status === 'reacquired' || b.status === 'reacquired') continue;
    const delta = b.u - a.u;
    if (delta <= 0) continue;
    if (targetU >= a.u && targetU <= b.u) {
      const ratio = (targetU - a.u) / delta;
      const time = a.t + ratio * (b.t - a.t);
      return {
        progress: target,
        time,
        elapsed: time - (analysis.startCrossing?.time ?? samples[0]!.t),
        fromSample: i,
      };
    }
  }
  return null;
}

/**
 * Recorded (raw) position at lap-relative progress, interpolated between the
 * two samples that bracket it. Off-track samples keep their raw x/y, so a car
 * in the pit lane is drawn in the pit lane rather than snapped to the line.
 */
export function positionAtProgress(analysis: LapAnalysis, progress: number): { x: number; y: number; t: number; elapsed: number } | null {
  const target = analysis.startProgress + Math.max(0, Math.min(analysis.track.totalLength, progress));
  const samples = analysis.samples;
  const startIndex = analysis.startCrossing?.fromSample ?? 0;
  for (let i = Math.max(0, startIndex); i < samples.length - 1; i += 1) {
    const a = samples[i]!;
    const b = samples[i + 1]!;
    if (a.u === null || b.u === null) continue;
    if (a.status === 'reacquired' || b.status === 'reacquired') continue;
    const delta = b.u - a.u;
    if (delta <= 0) continue;
    if (target >= a.u && target <= b.u) {
      const ratio = (target - a.u) / delta;
      const start = analysis.startCrossing?.time ?? samples[0]!.t;
      return {
        x: a.x + (b.x - a.x) * ratio,
        y: a.y + (b.y - a.y) * ratio,
        t: a.t + (b.t - a.t) * ratio,
        elapsed: a.t + (b.t - a.t) * ratio - start,
      };
    }
  }
  return null;
}

/** Lap progress and raw position at a lap-relative elapsed time. */
export function progressAtElapsed(analysis: LapAnalysis, elapsed: number): {
  readonly progress: number;
  readonly x: number;
  readonly y: number;
  readonly t: number;
} | null {
  const start = analysis.startCrossing?.time ?? analysis.samples[0]!.t;
  const time = start + elapsed;
  const u = unwrappedProgressAt(analysis.samples, time);
  const position = rawPositionAt(analysis.lap.samples, time);
  if (u === null || position === null) return null;
  return {
    progress: Math.max(0, Math.min(analysis.track.totalLength, u - analysis.startProgress)),
    x: position.x,
    y: position.y,
    t: time,
  };
}

export interface SectorDelta {
  readonly gate: MeasuredGate;
  readonly index: number;
  readonly reference: SectorPass;
  readonly compare: SectorPass;
  /** compare - reference; negative means the compared lap was quicker. */
  readonly delta: number;
  readonly referenceElapsed: number;
  readonly compareElapsed: number;
}

export interface LapComparison {
  readonly reference: LapAnalysis;
  readonly compare: LapAnalysis;
  readonly comparable: boolean;
  readonly blockedReason: string | null;
  readonly sectors: readonly SectorDelta[];
  readonly lapTimeDelta: number | null;
}

export function compareLaps(reference: LapAnalysis, compare: LapAnalysis): LapComparison {
  const blocked = reference.status === 'valid' && compare.status === 'valid' ? null : [
    reference.status !== 'valid' ? `${reference.lap.label}：${reference.reasons.join('；')}` : '',
    compare.status !== 'valid' ? `${compare.lap.label}：${compare.reasons.join('；')}` : '',
  ].filter(Boolean).join('  ');

  if (blocked !== null) {
    return { reference, compare, comparable: false, blockedReason: blocked, sectors: [], lapTimeDelta: null };
  }

  const referenceById = new Map(reference.sectors.map((pass) => [pass.gate.id, pass]));
  const sectors: SectorDelta[] = [];
  for (const pass of compare.sectors) {
    const other = referenceById.get(pass.gate.id);
    if (!other || !other.crossing || !pass.crossing) continue;
    if (other.elapsed === null || pass.elapsed === null) continue;
    sectors.push({
      gate: pass.gate,
      index: pass.index,
      reference: other,
      compare: pass,
      delta: pass.elapsed - other.elapsed,
      referenceElapsed: other.elapsed,
      compareElapsed: pass.elapsed,
    });
  }

  const lapTimeDelta = reference.lapTime !== null && compare.lapTime !== null
    ? compare.lapTime - reference.lapTime
    : null;
  return { reference, compare, comparable: true, blockedReason: null, sectors, lapTimeDelta };
}

export interface SessionAnalysis {
  readonly session: SessionData;
  readonly track: MeasuredTrack;
  readonly laps: readonly LapAnalysis[];
}

export function analyzeSession(session: SessionData, track: MeasuredTrack, options: MatchOptions = {}): SessionAnalysis {
  return {
    session,
    track,
    laps: session.laps.map((lap) => analyzeLap(track, lap, options)),
  };
}

