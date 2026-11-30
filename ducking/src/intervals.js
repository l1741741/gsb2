// Narration interval merging.
//
// Intervals are half-open [start, end) in seconds. They can arrive unsorted,
// overlapping, touching or empty. Merging happens *before* envelope shaping so
// that overlapping statements never produce two independent ducking dips.
//
// Two distinct merges are reported separately, because they answer different
// questions:
//
//   - overlap merge: intervals that intersect or touch become one region;
//   - hold bridge:   a pause of at most `hold` seconds between two regions also
//                    becomes one region, so a short breath between phrases does
//                    not release the bed and immediately duck it again.
//
// The CLI report shows both counts (input -> after overlap -> after bridge) so
// the operator can see which rule fired.

export class IntervalError extends Error {
  constructor(message) {
    super(message);
    this.name = 'IntervalError';
  }
}

export const EPSILON = 1e-9;

function finiteNumber(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new IntervalError(`${name} must be a finite number of seconds`);
  }
  return value;
}

function normalisePair(interval, index) {
  let start;
  let end;
  if (Array.isArray(interval)) {
    if (interval.length !== 2) throw new IntervalError(`interval ${index} must be [start, end]`);
    [start, end] = interval;
  } else if (interval && typeof interval === 'object') {
    ({ start, end } = interval);
  } else {
    throw new IntervalError(`interval ${index} must be {start, end} or [start, end]`);
  }
  finiteNumber(start, `interval ${index} start`);
  finiteNumber(end, `interval ${index} end`);
  if (end < start) throw new IntervalError(`interval ${index} ends before it starts (${start}..${end})`);
  return { start, end };
}

/**
 * Merge intervals into sorted, disjoint, non-empty regions.
 *
 * @param {Array<{start:number,end:number}|[number,number]>} intervals
 * @param {{bridge?:number}} [options] bridge gap up to this many seconds
 * @returns {Array<{start:number,end:number}>}
 */
export function mergeIntervals(intervals, { bridge = 0 } = {}) {
  if (!Array.isArray(intervals)) throw new IntervalError('intervals must be an array');
  if (!Number.isFinite(bridge) || bridge < 0) throw new IntervalError('bridge must be a non-negative number');

  const nonEmpty = intervals
    .map(normalisePair)
    .filter((interval) => interval.end - interval.start > EPSILON);
  nonEmpty.sort((a, b) => a.start - b.start || a.end - b.end);

  const merged = [];
  for (const interval of nonEmpty) {
    const last = merged[merged.length - 1];
    // <= bridges touching intervals and pauses no longer than `bridge`.
    if (last && interval.start <= last.end + bridge + EPSILON) {
      if (interval.end > last.end) last.end = interval.end;
    } else {
      merged.push({ start: interval.start, end: interval.end });
    }
  }
  return merged;
}

/**
 * Diagnostic accounting for the report: how many intervals came in, how many
 * survive the overlap merge, how many survive the hold bridge, and how much
 * time each rule collapsed:
 *
 *   overlapSharedDuration  time covered by more than one input interval
 *   bridgedGapDuration     pause time the hold bridge leaves ducked
 */
export function describeMerges(intervals, { bridge = 0 } = {}) {
  if (!Array.isArray(intervals)) throw new IntervalError('intervals must be an array');
  const normalised = intervals.map(normalisePair);
  const durationOf = (list) => list.reduce((sum, interval) => sum + Math.max(0, interval.end - interval.start), 0);
  const inputDuration = durationOf(normalised);
  const byOverlap = mergeIntervals(intervals);
  const bridged = mergeIntervals(intervals, { bridge });
  const overlapDuration = durationOf(byOverlap);
  const mergedDuration = durationOf(bridged);
  return {
    inputIntervals: normalised.length,
    mergedByOverlap: byOverlap.length,
    mergedWithHoldBridge: bridged.length,
    inputDuration,
    mergedDuration,
    overlapSharedDuration: Math.max(0, inputDuration - overlapDuration),
    bridgedGapDuration: Math.max(0, mergedDuration - overlapDuration),
    regions: bridged,
  };
}
