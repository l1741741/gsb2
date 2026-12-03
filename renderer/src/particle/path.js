// Emitter path evaluation.
//
// A path is an ordered list of keyframes { t, x, y, angle? }.
// Position is piecewise linear in time. The emitter orientation on a segment
// is either the keyframe's explicit `angle` (radians) or the segment heading
// atan2(dy, dx). At an interior keyframe time the OUTGOING segment is used, so
// a sharp corner produces an instantaneous heading change exactly at that t —
// this is the rotation the local-space particles must follow.

export function segmentHeading(p0, p1) {
  return Math.atan2(p1.y - p0.y, p1.x - p0.x);
}

export function normalizeAngle(angle) {
  if (!Number.isFinite(angle)) return 0;
  // Keep angles in (-PI, PI] for stable display/comparison.
  let a = angle % (Math.PI * 2);
  if (a > Math.PI) a -= Math.PI * 2;
  if (a <= -Math.PI) a += Math.PI * 2;
  return a;
}

// Returns the emitter world transform and its segment velocity at time t.
export function emitterAt(path, t) {
  if (!path || !Array.isArray(path.points) || path.points.length === 0) {
    throw new Error('emitterAt: path requires at least one keyframe');
  }
  const points = path.points;
  const n = points.length;

  if (n === 1) {
    const p = points[0];
    return {
      x: p.x,
      y: p.y,
      angle: p.angle ?? 0,
      vx: 0,
      vy: 0,
      segmentIndex: 0,
    };
  }

  const first = points[0];
  const last = points[n - 1];

  if (t <= first.t) {
    const next = points[1];
    const dt = next.t - first.t;
    return {
      x: first.x,
      y: first.y,
      angle: first.angle ?? segmentHeading(first, next),
      vx: dt > 0 ? (next.x - first.x) / dt : 0,
      vy: dt > 0 ? (next.y - first.y) / dt : 0,
      segmentIndex: 0,
    };
  }

  if (t >= last.t) {
    const prev = points[n - 2];
    const dt = last.t - prev.t;
    return {
      x: last.x,
      y: last.y,
      angle: last.angle ?? segmentHeading(prev, last),
      vx: dt > 0 ? (last.x - prev.x) / dt : 0,
      vy: dt > 0 ? (last.y - prev.y) / dt : 0,
      segmentIndex: n - 2,
    };
  }

  // Find the segment [i, i+1] containing t. At exactly a keyframe time this
  // advances to the outgoing segment (half-open convention).
  let i = 0;
  while (i < n - 2 && t >= points[i + 1].t) {
    i += 1;
  }

  const p0 = points[i];
  const p1 = points[i + 1];
  const dt = p1.t - p0.t;
  const u = dt > 0 ? (t - p0.t) / dt : 0;

  return {
    x: p0.x + (p1.x - p0.x) * u,
    y: p0.y + (p1.y - p0.y) * u,
    angle: p0.angle ?? segmentHeading(p0, p1),
    vx: dt > 0 ? (p1.x - p0.x) / dt : 0,
    vy: dt > 0 ? (p1.y - p0.y) / dt : 0,
    segmentIndex: i,
  };
}

// All distinct keyframe times, sorted ascending (used by the timeline marks).
export function pathKeyTimes(paths) {
  const times = new Set();
  for (const path of paths ?? []) {
    for (const point of path.points ?? []) {
      if (Number.isFinite(point.t)) times.add(point.t);
    }
  }
  return [...times].sort((a, b) => a - b);
}
