// Protected / ignored regions and the line-core classification they feed.
//
// Requirement 2: the thin-line treatment must only act near line art and must
// not turn soft shadows into hard edges. Rather than a global threshold on
// alpha, "line core" is a local, scale-aware decision:
//
//   gradient(x,y) = |∇coverage|      (central difference, alpha per pixel)
//   core(x,y)     = coverage > min AND gradient >= max(edgeSlope, relativeEdge * localPeak)
//
// A 1 px hairline jumps from 0 to full alpha over about one pixel, so it is a
// core even when faint. A soft shadow ramps over many pixels, so its gradient
// is small relative to its own peak and it stays "soft". The protection weight
// is measured as distance to the nearest *core* pixel, not to any ink: a soft
// shadow that is nowhere near a hard line keeps weight 0 and is left to the
// ordinary resampler unchanged.
//
// Requirement 3: `protect` and `ignore` rectangles are plain, diffable data
// (JSON) in source-image pixels, so an artist or pipeline can pin a region
// that must never break, or exclude a smudge from automatic protection.
// Regions also accept normalized 0..1 coordinates so the same mask survives a
// re-export at another canvas size.

function clamp01(value) {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

/** Coverage (alpha/255) as a Float32Array. */
export function coverage(rgba, width, height) {
  const out = new Float32Array(width * height);
  for (let i = 0, p = 3; i < out.length; i += 1, p += 4) out[i] = rgba[p] / 255;
  return out;
}

function localPeak(cover, width, height, x, y, radius) {
  let peak = 0;
  const x0 = Math.max(0, x - radius);
  const x1 = Math.min(width - 1, x + radius);
  const y0 = Math.max(0, y - radius);
  const y1 = Math.min(height - 1, y + radius);
  for (let yy = y0; yy <= y1; yy += 1) {
    const row = yy * width;
    for (let xx = x0; xx <= x1; xx += 1) {
      const v = cover[row + xx];
      if (v > peak) peak = v;
    }
  }
  return peak;
}

/**
 * Classify pixels into line cores and soft areas.
 *
 * @param {Float32Array} cover normalised coverage, length width*height
 * @param {number} width
 * @param {number} height
 * @param {object} [options]
 * @param {number} [options.edgeSlope] absolute gradient floor (alpha/pixel)
 * @param {number} [options.relativeEdge] gradient floor as a fraction of the local peak
 * @param {number} [options.peakRadius] neighbourhood used for the local peak
 * @param {number} [options.minCoverage] below this counts as empty
 * @returns {{ core: Uint8Array, soft: Uint8Array, ink: Uint8Array }}
 */
export function classify(cover, width, height, {
  edgeSlope = 0.18,
  relativeEdge = 0.28,
  peakRadius = 2,
  minCoverage = 0.02,
} = {}) {
  const n = width * height;
  const core = new Uint8Array(n);
  const ink = new Uint8Array(n);

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = y * width + x;
      const c = cover[i];
      if (c <= minCoverage) continue;
      ink[i] = 1;
      const left = cover[y * width + Math.max(0, x - 1)];
      const right = cover[y * width + Math.min(width - 1, x + 1)];
      const up = cover[Math.max(0, y - 1) * width + x];
      const down = cover[Math.min(height - 1, y + 1) * width + x];
      const gx = (right - left) * 0.5;
      const gy = (down - up) * 0.5;
      const gradient = Math.hypot(gx, gy);
      // A hard 1 px line can have a zero central difference (both neighbours
      // are empty), so also look at the strongest contrast to any neighbour.
      // A soft ramp has a small contrast everywhere and stays soft.
      let contrast = 0;
      for (let dy = -1; dy <= 1; dy += 1) {
        const yy = y + dy;
        if (yy < 0 || yy >= height) continue;
        for (let dx = -1; dx <= 1; dx += 1) {
          if (dx === 0 && dy === 0) continue;
          const xx = x + dx;
          if (xx < 0 || xx >= width) continue;
          const delta = Math.abs(cover[yy * width + xx] - c);
          if (delta > contrast) contrast = delta;
        }
      }
      const hardness = Math.max(contrast, gradient);
      const peak = localPeak(cover, width, height, x, y, peakRadius);
      const threshold = Math.max(edgeSlope, relativeEdge * peak);
      if (hardness >= threshold) core[i] = 1;
    }
  }

  // Grow cores by one pixel *within ink* so the opaque interior of a thick
  // line is protected at full weight instead of only its anti-aliased rim.
  const grown = new Uint8Array(core);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = y * width + x;
      if (!core[i]) continue;
      for (let dy = -1; dy <= 1; dy += 1) {
        const yy = y + dy;
        if (yy < 0 || yy >= height) continue;
        for (let dx = -1; dx <= 1; dx += 1) {
          const xx = x + dx;
          if (xx < 0 || xx >= width) continue;
          const j = yy * width + xx;
          if (ink[j]) grown[j] = 1;
        }
      }
    }
  }

  const soft = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) soft[i] = ink[i] && !grown[i] ? 1 : 0;
  return { core: grown, soft, ink };
}

/** Euclidean distance (in pixels) to the nearest core pixel, capped at `cap`. */
function distanceToCore(core, width, height, cap) {
  const inf = cap + 1;
  const dist = new Float32Array(width * height).fill(inf);
  for (let i = 0; i < dist.length; i += 1) if (core[i]) dist[i] = 0;

  // Two-pass chamfer distance. 1 / sqrt(2) weights approximate Euclidean.
  const D1 = 1;
  const D2 = Math.SQRT2;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = y * width + x;
      let best = dist[i];
      if (x > 0) best = Math.min(best, dist[i - 1] + D1);
      if (y > 0) best = Math.min(best, dist[i - width] + D1);
      if (x > 0 && y > 0) best = Math.min(best, dist[i - width - 1] + D2);
      if (x < width - 1 && y > 0) best = Math.min(best, dist[i - width + 1] + D2);
      dist[i] = best;
    }
  }
  for (let y = height - 1; y >= 0; y -= 1) {
    for (let x = width - 1; x >= 0; x -= 1) {
      const i = y * width + x;
      let best = dist[i];
      if (x < width - 1) best = Math.min(best, dist[i + 1] + D1);
      if (y < height - 1) best = Math.min(best, dist[i + width] + D1);
      if (x < width - 1 && y < height - 1) best = Math.min(best, dist[i + width + 1] + D2);
      if (x > 0 && y < height - 1) best = Math.min(best, dist[i + width - 1] + D2);
      dist[i] = best;
    }
  }
  return dist;
}

/**
 * Build protection weights in source space.
 *
 * weight 1 at line cores, linear falloff over `supportRadius` pixels, and 0
 * elsewhere. Soft-shadow pixels away from any core stay at 0.
 *
 * @returns {{
 *   weights: Float32Array,
 *   core: Uint8Array,
 *   soft: Uint8Array,
 *   ink: Uint8Array,
 *   support: Uint8Array,
 *   distanceToCore: Float32Array
 * }}
 */
export function protectionWeights(cover, width, height, {
  supportRadius = 2,
  ...classifyOptions
} = {}) {
  const radius = Math.max(1, supportRadius);
  const { core, soft, ink } = classify(cover, width, height, classifyOptions);
  const distance = distanceToCore(core, width, height, radius);
  const weights = new Float32Array(width * height);
  const support = new Uint8Array(width * height);
  for (let i = 0; i < weights.length; i += 1) {
    const d = distance[i];
    if (d <= 0.001) {
      weights[i] = core[i] ? 1 : 0;
      if (core[i]) support[i] = 1;
    } else if (d <= radius) {
      weights[i] = 1 - d / radius;
      support[i] = 1;
    }
  }
  for (let i = 0; i < weights.length; i += 1) {
    // Never protect pixels that hold no ink at all; this keeps unrelated
    // background out of the "soft" accounting and out of the weight sums.
    if (!ink[i]) weights[i] = 0;
  }
  return { weights, core, soft, ink, support, distanceToCore: distance };
}

// ---------------------------------------------------------------------------
// Manual regions
// ---------------------------------------------------------------------------

export function emptyRegionMask() {
  return { protect: [], ignore: [] };
}

const REGION_FIELDS = ['x', 'y', 'width', 'height'];

/**
 * Validate and clamp a hand-written region mask.
 *
 * Region shape (JSON):
 *   { "x": 12, "y": 40, "width": 30, "height": 80,
 *     "unit": "px" | "normalized", "label": "left hairline" }
 *
 * `unit: "normalized"` means x/width are fractions of the source width and
 * y/height fractions of the source height, so a mask can be reused across
 * re-exports. Regions fully outside the canvas are dropped; partially
 * overlapping ones are clipped.
 *
 * @returns {{ protect: object[], ignore: object[], dropped: object[] }}
 */
export function validateRegionMask(mask, sourceWidth, sourceHeight) {
  if (!mask || typeof mask !== 'object') throw new TypeError('mask must be an object');
  const result = { protect: [], ignore: [], dropped: [] };
  for (const key of ['protect', 'ignore']) {
    const list = mask[key] ?? [];
    if (!Array.isArray(list)) throw new TypeError(`mask.${key} must be an array`);
    for (const [index, region] of list.entries()) {
      if (!region || typeof region !== 'object') {
        throw new TypeError(`mask.${key}[${index}] must be an object`);
      }
      for (const name of REGION_FIELDS) {
        const value = region[name];
        if (!Number.isFinite(value)) {
          throw new TypeError(`mask.${key}[${index}].${name} must be a finite number`);
        }
        if ((name === 'width' || name === 'height') && value <= 0) {
          throw new RangeError(`mask.${key}[${index}].${name} must be positive`);
        }
      }
      const unit = region.unit ?? 'px';
      if (unit !== 'px' && unit !== 'normalized') {
        throw new TypeError(`mask.${key}[${index}].unit must be "px" or "normalized"`);
      }
      const sx = unit === 'normalized' ? sourceWidth : 1;
      const sy = unit === 'normalized' ? sourceHeight : 1;
      const left = Math.max(0, Math.floor(region.x * sx));
      const top = Math.max(0, Math.floor(region.y * sy));
      const right = Math.min(sourceWidth, Math.ceil((region.x + region.width) * sx));
      const bottom = Math.min(sourceHeight, Math.ceil((region.y + region.height) * sy));
      const entry = {
        x: left,
        y: top,
        width: Math.max(0, right - left),
        height: Math.max(0, bottom - top),
        label: typeof region.label === 'string' ? region.label : undefined,
      };
      if (entry.width === 0 || entry.height === 0) {
        result.dropped.push({ key, index, reason: 'outside image bounds', region });
        continue;
      }
      result[key].push(entry);
    }
  }
  return result;
}

/**
 * Merge automatic weights with manual regions.
 *
 * Precedence: ignore > protect > automatic. An explicit ignore wins so a
 * mistake in a protect rectangle cannot force protection onto a deliberately
 * excluded area. The returned `origin` map records the reason per source pixel:
 * 0 auto, 1 protect, 2 ignore.
 *
 * @returns {{ weights: Float32Array, origin: Uint8Array, protectPixels: number, ignorePixels: number }}
 */
export function applyRegions(weights, width, height, regions) {
  const merged = Float32Array.from(weights);
  const origin = new Uint8Array(width * height);
  let protectPixels = 0;
  let ignorePixels = 0;

  for (const region of regions.protect) {
    for (let y = region.y; y < region.y + region.height; y += 1) {
      for (let x = region.x; x < region.x + region.width; x += 1) {
        const i = y * width + x;
        merged[i] = 1;
        origin[i] = 1;
        protectPixels += 1;
      }
    }
  }
  for (const region of regions.ignore) {
    for (let y = region.y; y < region.y + region.height; y += 1) {
      for (let x = region.x; x < region.x + region.width; x += 1) {
        const i = y * width + x;
        merged[i] = 0;
        origin[i] = 2;
        ignorePixels += 1;
      }
    }
  }

  return { weights: merged, origin, protectPixels, ignorePixels };
}
