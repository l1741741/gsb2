// Bottle body of revolution: a radius profile r(h) measured in millimetres.
// The profile is a polyline of { height, radius } knots. Heights increase
// monotonically and heights/radii are finite, non-negative numbers.

function assertFinite(value, name) {
  if (!Number.isFinite(value)) throw new TypeError(`${name} must be a finite number`);
  return value;
}

function assertNonNegative(value, name) {
  const number = assertFinite(value, name);
  if (number < 0) throw new RangeError(`${name} must be non-negative`);
  return number;
}

function toKnot(entry, index) {
  const height = Array.isArray(entry) ? entry[0] : entry?.height;
  const radius = Array.isArray(entry) ? entry[1] : entry?.radius;
  return {
    height: assertNonNegative(height, `samples[${index}].height`),
    radius: assertNonNegative(radius, `samples[${index}].radius`),
  };
}

/**
 * Normalise a bottle profile. Samples may be [height, radius] pairs or
 * { height, radius } objects. The body ends at `height`; the first knot
 * normally sits at height 0 and the last at the body height, but a partial
 * profile is also accepted (radius is clamped beyond the sampled range).
 */
export function createProfile({ height, samples }) {
  if (!Array.isArray(samples) || samples.length < 2) {
    throw new TypeError('profile samples must contain at least two entries');
  }
  const knots = samples.map(toKnot);
  for (let index = 1; index < knots.length; index += 1) {
    if (knots[index].height <= knots[index - 1].height) {
      throw new RangeError('profile sample heights must increase monotonically');
    }
  }
  const lastHeight = knots.at(-1).height;
  const bodyHeight = height === undefined ? lastHeight : assertFinite(height, 'height');
  if (bodyHeight <= 0) throw new RangeError('profile height must be positive');
  if (bodyHeight < knots[0].height) {
    throw new RangeError('profile height must not be below the first sample height');
  }
  return {
    height: bodyHeight,
    knots,
  };
}

export function profileHeight(profile) {
  return profile.height;
}

/** Radius at an absolute height, linearly interpolated between knots. */
export function radiusAt(profile, height) {
  const h = assertFinite(height, 'height');
  const knots = profile.knots;
  if (h <= knots[0].height) return knots[0].radius;
  if (h >= knots.at(-1).height) return knots.at(-1).radius;
  for (let index = 1; index < knots.length; index += 1) {
    const right = knots[index];
    if (h <= right.height) {
      const left = knots[index - 1];
      const span = right.height - left.height;
      return left.radius + ((h - left.height) / span) * (right.radius - left.radius);
    }
  }
  return knots.at(-1).radius;
}

/** Derivative dr/dh immediately around a height (one-sided at the ends). */
export function slopeAt(profile, height) {
  const knots = profile.knots;
  const h = assertFinite(height, 'height');
  if (h <= knots[0].height) {
    return (knots[1].radius - knots[0].radius) / (knots[1].height - knots[0].height);
  }
  if (h >= knots.at(-1).height) {
    return (knots.at(-1).radius - knots.at(-2).radius)
      / (knots.at(-1).height - knots.at(-2).height);
  }
  for (let index = 1; index < knots.length; index += 1) {
    const right = knots[index];
    if (h <= right.height) {
      const left = knots[index - 1];
      return (right.radius - left.radius) / (right.height - left.height);
    }
  }
  return 0;
}

export function minRadius(profile, start = 0, end = profile.height) {
  let value = Infinity;
  for (const h of sampleHeights(profile, start, end)) {
    value = Math.min(value, radiusAt(profile, h));
  }
  return value;
}

export function maxRadius(profile, start = 0, end = profile.height) {
  let value = -Infinity;
  for (const h of sampleHeights(profile, start, end)) {
    value = Math.max(value, radiusAt(profile, h));
  }
  return value;
}

/**
 * Heights at which to evaluate a band. Knots inside the band are included so
 * piecewise-linear extrema are never skipped; `segments` adds even spacing.
 */
export function sampleHeights(profile, start, end, segments = 32) {
  assertFinite(start, 'start');
  assertFinite(end, 'end');
  if (end < start) throw new RangeError('band end must not precede band start');
  if (!Number.isInteger(segments) || segments < 1) {
    throw new RangeError('segments must be a positive integer');
  }
  const heights = new Set([start, end]);
  for (const knot of profile.knots) {
    if (knot.height > start && knot.height < end) heights.add(knot.height);
  }
  for (let index = 1; index < segments; index += 1) {
    heights.add(start + ((end - start) * index) / segments);
  }
  return [...heights].sort((a, b) => a - b);
}

export function profileToJSON(profile) {
  return { height: profile.height, samples: profile.knots.map(({ height, radius }) => [height, radius]) };
}

export function profileFromJSON(json) {
  if (!json || typeof json !== 'object') throw new TypeError('profile JSON must be an object');
  return createProfile({ height: json.height, samples: json.samples });
}

/**
 * Clip a knot list to `height`: knots above it are dropped and, when the
 * profile changes at the cut, an interpolated knot is added exactly at
 * `height`. Lets the UI change body height without inventing a flat segment.
 */
export function truncateSamples(samples, height) {
  const knots = samples.map(toKnot);
  const limit = assertFinite(height, 'height');
  if (limit <= knots[0].height) return [knots[0]];
  const inside = knots.filter((knot) => knot.height <= limit);
  const last = inside.at(-1);
  if (last.height === limit || !knots.some((knot) => knot.height > limit)) {
    return inside;
  }
  const right = knots.find((knot) => knot.height > limit);
  const span = right.height - last.height;
  const t = span === 0 ? 0 : (limit - last.height) / span;
  return [...inside, { height: limit, radius: last.radius + t * (right.radius - last.radius) }];
}
