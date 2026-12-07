const FULL_TURN = 360;
/** A gap wider than this is flagged as undersampled by the proofing page. */
export const WIDE_GAP_DEGREES = 120;

/**
 * Wrap an angle into [0, 360). `360`, `-0`, and `-360` all become `0`.
 */
export function normalizeAngle(angle) {
  if (!Number.isFinite(angle)) {
    throw new TypeError('angle must be a finite number');
  }
  const wrapped = ((angle % FULL_TURN) + FULL_TURN) % FULL_TURN;
  return wrapped === 0 ? 0 : wrapped;
}

/**
 * Shortest distance between two headings, in degrees (0..180).
 */
export function circularDistance(a, b) {
  const distance = Math.abs(normalizeAngle(a - b));
  return Math.min(distance, FULL_TURN - distance);
}

/**
 * Clockwise distance from `from` to `to`, in degrees [0, 360).
 */
export function clockwiseDistance(from, to) {
  return normalizeAngle(to - from);
}

export function sortViewsByAngle(views) {
  return [...views].sort((a, b) => normalizeAngle(a.angle) - normalizeAngle(b.angle));
}

function assertUniqueAngles(views) {
  const sorted = sortViewsByAngle(views);
  for (let i = 1; i < sorted.length; i += 1) {
    if (circularDistance(sorted[i - 1].angle, sorted[i].angle) < 1e-9) {
      throw new RangeError('views contain duplicate angles; deduplicate before sampling');
    }
  }
  return sorted;
}

/**
 * Pick either the closest photograph or a linear crossfade between the two
 * photographs whose clockwise arc contains the requested heading.
 *
 * The table is circular: the last and first photograph form a normal interval,
 * and intervals do not need to be evenly spaced.
 *
 * @param {Array<{angle:number}>} views views with finite headings
 * @param {number} angle requested camera heading
 * @param {'nearest'|'blend'} mode
 */
export function sampleViews(views, angle, mode = 'nearest') {
  const target = normalizeAngle(angle);
  if (!Array.isArray(views)) {
    throw new TypeError('views must be an array');
  }
  if (mode !== 'nearest' && mode !== 'blend') {
    throw new RangeError(`unsupported sampling mode: ${mode}`);
  }

  const empty = {
    angle: target,
    mode,
    layers: [],
    gap: null,
    span: 0,
    distance: null,
    exact: false,
    fromAngle: null,
    toAngle: null,
    progress: null,
    wideGap: false,
  };
  if (views.length === 0) return empty;

  if (mode === 'nearest') {
    let best = null;
    for (const view of views) {
      const distance = circularDistance(view.angle, target);
      if (best === null || distance < best.distance - 1e-12) {
        best = { view, distance };
      }
    }
    return {
      ...empty,
      layers: [{ view: best.view, weight: 1 }],
      distance: best.distance,
      exact: best.distance < 1e-9,
    };
  }

  const sorted = views.length === 1 ? views : assertUniqueAngles(views);

  for (const view of sorted) {
    if (circularDistance(view.angle, target) < 1e-9) {
      return {
        ...empty,
        layers: [{ view, weight: 1 }],
        distance: 0,
        exact: true,
      };
    }
  }

  if (sorted.length === 1) {
    return {
      ...empty,
      layers: [{ view: sorted[0], weight: 1 }],
      distance: circularDistance(sorted[0].angle, target),
    };
  }

  for (let index = 0; index < sorted.length; index += 1) {
    const from = sorted[index];
    const to = sorted[(index + 1) % sorted.length];
    const gap = clockwiseDistance(from.angle, to.angle);
    if (gap <= 0) continue;
    const offset = clockwiseDistance(from.angle, target);
    if (offset < gap) {
      const progress = offset / gap;
      return {
        ...empty,
        layers: [
          { view: from, weight: 1 - progress },
          { view: to, weight: progress },
        ],
        gap,
        span: gap,
        distance: Math.min(offset, gap - offset),
        fromAngle: normalizeAngle(from.angle),
        toAngle: normalizeAngle(to.angle),
        progress,
        wideGap: gap > WIDE_GAP_DEGREES,
      };
    }
  }

  // The arcs partition the circle, so this is unreachable for unique angles.
  throw new Error('could not locate a circular interval for the requested angle');
}
