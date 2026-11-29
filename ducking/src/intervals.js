// Interval handling for narration regions.
//
// Intervals are half-open [start, end) in seconds, can arrive in any order,
// overlapping, touching, or empty. They are merged *before* envelope shaping so
// that two overlapping statements never trigger two independent ducking dips.

export class IntervalError extends Error {
  constructor(message) {
    super(message);
    this.name = 'IntervalError';
  }
}

export const EPSILON = 1e-9;

function finite(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new IntervalError(`${name} must be a finite number of seconds`);
  }
  return value;
}

/**
 * Merge [start, end) intervals. Overlapping or touching intervals always merge.
 * `bridge` additionally merges a gap when `next.start - last.end <= bridge`:
 * with `bridge = hold`, a pause shorter than the hold time keeps the bed down
 * instead of releasing and attacking again, so a short phrase never produces
 * two separate dips.
 *
 * @param {Array<{start:number,end:number}>|Array<[number,number]>} intervals
 * @param {{bridge?:number}} [options]
 * @returns {Array<{start:number,end:number}>} sorted, disjoint, non-empty
 */
export function mergeIntervals(intervals, { bridge = 0 } = {}) {
  if (!Array.isArray(intervals)) throw new IntervalError('intervals must be an array');
  if (!Number.isFinite(bridge) || bridge < 0) throw new IntervalError('bridge must be a non-negative number');
  const normalised = intervals.map((interval, index) => {
    let start;
    let end;
    if (Array.isArray(interval)) {
      [start, end] = interval;
    } else if (interval && typeof interval === 'object') {
      ({ start, end } = interval);
    } else {
      throw new IntervalError(`interval ${index} must be {start,end} or [start,end]`);
    }
    finite(start, `interval ${index} start`);
    finite(end, `interval ${index} end`);
    if (end < start) throw new IntervalError(`interval ${index} ends before it starts (${start}..${end})`);
    return { start, end };
  });

  const nonEmpty = normalised.filter((interval) => interval.end - interval.start > EPSILON);
  nonEmpty.sort((a, b) => a.start - b.start || a.end - b.end);

  const merged = [];
  for (const interval of nonEmpty) {
    const last = merged[merged.length - 1];
    // Overlap, touch, or a pause no longer than `bridge` => one gesture.
    if (last && interval.start <= last.end + bridge + EPSILON) {
      if (interval.end > last.end) last.end = interval.end;
    } else {
      merged.push({ start: interval.start, end: interval.end });
    }
  }
  return merged;
}

/**
 * Diagnostic view of what merging did, used in the CLI report.
 * The report below counts both overlap and bridged pauses as "shared".
 */
export function describeMerges(intervals, { bridge = 0 } = {}) {
  const input = intervals.length;
  const inputDuration = intervals.reduce((sum, i) => {
    const [s, e] = Array.isArray(i) ? i : [i.start, i.end];
    return sum + Math.max(0, e - s);
  }, 0);
  const merged = mergeIntervals(intervals, { bridge });
  const mergedDuration = merged.reduce((sum, i) => sum + (i.end - i.start), 0);
  return {
    inputIntervals: input,
    mergedIntervals: merged.length,
    inputDuration,
    mergedDuration,
    // Time counted twice by overlap plus pauses bridged by `hold`.
    sharedDuration: Math.max(0, inputDuration - mergedDuration),
    regions: merged,
  };
}
