// Label placement and conformal-mapping analysis for a body of revolution.
//
// Conventions
// -----------
// The label is a flat rectangle of `width` x `height` millimetres. It is applied
// to the vertical band [bottom, bottom + height] and is assumed to cover the
// full circumference (one wrap). The horizontal artwork coordinate u in
// [0, width] maps linearly to azimuth in [startAngle, startAngle + 2*pi).
// Therefore the local horizontal scale at height h is
//
//   kH(h) = r(h) / (width / 2*pi) = circumference(h) / width
//
// i.e. exactly "the specified label width matched against the local
// circumference". kH = 1 at the height where the circumference equals the
// printed width; that height is reported as `zeroStretchHeight` when it falls
// inside the band.
//
// Vertically the artwork coordinate v in [0, height] maps linearly to h, so the
// meridian (surface) length per unit artwork height is
//
//   kV(h) = sqrt(1 + r'(h)^2)
//
// Reported values
// ---------------
// For each of the three places a print sample can distort:
//   * slope       — `stretch.vertical`: kV along the taper. 0% at a cylinder.
//   * height change — same field, sampled across the band; the extreme
//                    `maxSlopeDegrees` and the min/max deviation are both given.
//   * circumference joint — `seam.tab`: surface width of the flat joint
//                   allowance at the band's narrow and wide ends, plus its
//                   width variation as an absolute and percent figure.
//
// Sign convention: factors are >= 1 (a flat label can only be compressed onto
// a curved surface, or stretched by a slope). `stretch.signed` gives the signed
// deviation, negative when the artwork is stretched (joint tab wider than flat).

import { maxRadius, minRadius, radiusAt, sampleHeights, slopeAt, profileHeight } from './profile.js';

export const STATUS = Object.freeze({
  NORMAL: 'normal',
  CONFIRM: 'needs-confirmation',
  ILLEGAL: 'illegal',
});

export const DEFAULT_TOLERANCES = Object.freeze({
  // Deviation from a perfect 1:1 mapping that still counts as "normal".
  normalDeviation: 0.02,
  // Above this deviation the label cannot be conformed without visible damage.
  illegalDeviation: 0.25,
  // Minimum seam/joint allowance that makes the wrap practical.
  minSeamAllowanceMm: 1,
  // Tolerance when deciding the label is physically too short to wrap the
  // narrowest circumference (accounts for rounding of a nominal size).
  slackMm: 0.5,
});

export const DEFAULT_SEAM_ALLOWANCE_MM = 3;

function positiveNumber(value, name) {
  if (!Number.isFinite(value)) throw new TypeError(`${name} must be a finite number`);
  if (value <= 0) throw new RangeError(`${name} must be positive`);
  return value;
}

function finiteNumber(value, name) {
  if (!Number.isFinite(value)) throw new TypeError(`${name} must be a finite number`);
  return value;
}

function round(value, digits = 6) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/**
 * A physical sticker: printed size in millimetres plus optional artwork
 * metadata. `artwork` is metadata only (data URL + pixel size). The rendered
 * image is decoded by the preview layer so that this module stays DOM-free.
 */
export function createLabel(options = {}) {
  const width = positiveNumber(options.width, 'label.width');
  const height = positiveNumber(options.height, 'label.height');
  const seamAllowance = options.seamAllowanceMm === undefined
    ? DEFAULT_SEAM_ALLOWANCE_MM
    : finiteNumber(options.seamAllowanceMm, 'label.seamAllowanceMm');
  if (seamAllowance < 0) throw new RangeError('label.seamAllowanceMm must be non-negative');
  const artwork = options.artwork ?? null;
  if (artwork !== null && (typeof artwork !== 'object' || Array.isArray(artwork))) {
    throw new TypeError('label.artwork must be an object or null');
  }
  return {
    name: typeof options.name === 'string' ? options.name : 'label',
    width,
    height,
    seamAllowanceMm: seamAllowance,
    artwork: artwork === null ? null : { ...artwork },
  };
}

/**
 * Height inside [start, end] whose radius is closest to the requested radius.
 * When the profile does not reach the target the nearest extremum is returned
 * with `clamped: true`, so callers can tell "exact match" from "as close as
 * this bottle gets".
 */
export function heightAtRadius(profile, targetRadius, start = 0, end = profile.height) {
  const target = finiteNumber(targetRadius, 'targetRadius');
  const lo = Math.max(0, Math.min(start, end));
  const hi = Math.min(profileHeight(profile), Math.max(start, end));
  if (hi <= lo) {
    return { height: lo, radius: radiusAt(profile, lo), clamped: true };
  }
  const lowRadius = minRadius(profile, lo, hi);
  const highRadius = maxRadius(profile, lo, hi);
  if (Math.abs(highRadius - lowRadius) <= 1e-9 && Math.abs(target - lowRadius) <= 1e-9) {
    // Constant-radius stretch: every height in the band is a zero-stretch height.
    return { height: lo, radius: lowRadius, clamped: false };
  }
  if (target <= lowRadius || target >= highRadius) {
    const wantMin = target <= lowRadius;
    let best = null;
    for (const h of sampleHeights(profile, lo, hi, 96)) {
      const radius = radiusAt(profile, h);
      if (best === null || (wantMin ? radius < best.radius : radius > best.radius)) {
        best = { height: h, radius };
      }
    }
    return { height: best.height, radius: best.radius, clamped: true };
  }
  // Target lies strictly inside: find every crossing of the piecewise-linear
  // profile and pick the crossing nearest the band's vertical midpoint.
  const middle = (lo + hi) / 2;
  const crossings = [];
  const points = [
    { height: lo, radius: radiusAt(profile, lo) },
    ...profile.knots.filter((knot) => knot.height > lo && knot.height < hi),
    { height: hi, radius: radiusAt(profile, hi) },
  ];
  for (let index = 1; index < points.length; index += 1) {
    const a = points[index - 1];
    const b = points[index];
    if (b.height === a.height || b.radius === a.radius) continue;
    if (target < Math.min(a.radius, b.radius) || target > Math.max(a.radius, b.radius)) continue;
    const t = (target - a.radius) / (b.radius - a.radius);
    crossings.push(a.height + t * (b.height - a.height));
  }
  if (crossings.length === 0) {
    return { height: middle, radius: radiusAt(profile, middle), clamped: true };
  }
  let best = crossings[0];
  for (const h of crossings) {
    if (Math.abs(h - middle) < Math.abs(best - middle)) best = h;
  }
  return { height: best, radius: radiusAt(profile, best), clamped: false };
}

/**
 * Place a label on a bottle and analyse the resulting conformal distortion.
 *
 * `bottom` may place the band outside the body on purpose; the analysis then
 * reports an illegal placement instead of throwing, so a workshop can show the
 * failure state. `startAngle` rotates the artwork's u=0 meridian around the
 * bottle; the seam stays at that meridian (plus the overlap).
 */
export function placeLabel({ profile, label, bottom, startAngle = 0, tolerances } = {}) {
  if (!profile || !Array.isArray(profile.knots) || !Number.isFinite(profile.height)) {
    throw new TypeError('a normalized profile is required');
  }
  if (!label || !Number.isFinite(label.width) || !Number.isFinite(label.height)) {
    throw new TypeError('a label is required');
  }
  const bandBottom = finiteNumber(bottom, 'bottom');
  if (bandBottom < 0) throw new RangeError('bottom must be non-negative');
  const start = finiteNumber(startAngle, 'startAngle');
  const bandTop = bandBottom + label.height;
  const bodyHeight = profileHeight(profile);
  const limits = { ...DEFAULT_TOLERANCES, ...(tolerances ?? {}) };

  const nominalRadius = label.width / (2 * Math.PI);
  const sampleStart = Math.max(0, Math.min(bandBottom, bodyHeight));
  const sampleEnd = Math.min(bandTop, bodyHeight);
  const insideBody = sampleEnd > sampleStart && bandBottom < bodyHeight;

  const heights = insideBody ? sampleHeights(profile, sampleStart, sampleEnd, 96) : [sampleStart];
  const radii = heights.map((h) => radiusAt(profile, h));
  const minR = Math.min(...radii);
  const maxR = Math.max(...radii);
  const minRadiusHeight = heights[radii.indexOf(minR)];
  const maxRadiusHeight = heights[radii.indexOf(maxR)];
  const circumferenceMin = 2 * Math.PI * minR;
  const circumferenceMax = 2 * Math.PI * maxR;

  const factors = heights.map((height) => {
    const radius = radiusAt(profile, height);
    const slope = slopeAt(profile, height);
    const horizontalFactor = radius / nominalRadius;
    const verticalFactor = Math.sqrt(1 + slope * slope);
    return {
      height, radius, slope, horizontalFactor, verticalFactor,
      horizontalDeviation: horizontalFactor - 1,
      verticalDeviation: verticalFactor - 1,
    };
  });
  const pick = (compare) => factors.reduce((a, b) => (compare(a, b) ? a : b));
  const hMin = pick((a, b) => a.horizontalFactor <= b.horizontalFactor);
  const hMax = pick((a, b) => a.horizontalFactor >= b.horizontalFactor);
  const vMin = pick((a, b) => a.verticalFactor <= b.verticalFactor);
  const vMax = pick((a, b) => a.verticalFactor >= b.verticalFactor);
  const worst = pick((a, b) => Math.max(Math.abs(a.horizontalDeviation), Math.abs(a.verticalDeviation))
    >= Math.max(Math.abs(b.horizontalDeviation), Math.abs(b.verticalDeviation)));

  const targetInBand = insideBody && nominalRadius >= minR - 1e-9 && nominalRadius <= maxR + 1e-9;
  const zero = targetInBand ? heightAtRadius(profile, nominalRadius, sampleStart, sampleEnd) : null;
  const zeroStretchHeight = zero && !zero.clamped ? zero.height : null;

  const tabFlat = label.seamAllowanceMm;
  const seamOverlapAngle = tabFlat === 0 ? 0 : (2 * Math.PI * tabFlat) / label.width;
  const worstDeviation = Math.max(Math.abs(worst.horizontalDeviation), Math.abs(worst.verticalDeviation));
  const stretchApplies = insideBody && minR > 0;

  const reasons = [];
  if (bandBottom >= bodyHeight) {
    reasons.push({
      code: 'band-outside-body',
      severity: STATUS.ILLEGAL,
      message: `标贴带 ${bandBottom.toFixed(2)}–${bandTop.toFixed(2)} mm 完全位于瓶身高度 ${bodyHeight.toFixed(2)} mm 之外，无法容纳`,
    });
  } else if (bandTop > bodyHeight + 1e-6) {
    reasons.push({
      code: 'band-overflows-body',
      severity: STATUS.ILLEGAL,
      message: `标贴带顶部 ${bandTop.toFixed(2)} mm 超出瓶身高度 ${bodyHeight.toFixed(2)} mm，无法容纳`,
    });
  }
  if (minR <= 0) {
    reasons.push({ code: 'zero-radius', severity: STATUS.ILLEGAL, message: '标贴带内瓶身半径为零，无法包覆' });
  }
  if (minR > 0 && circumferenceMin > label.width + limits.slackMm) {
    reasons.push({
      code: 'band-too-wide',
      severity: STATUS.ILLEGAL,
      message: `标贴带最窄圆周 ${circumferenceMin.toFixed(2)} mm 大于标签宽度 ${label.width.toFixed(2)} mm，无法完整包覆`,
    });
  }
  if (stretchApplies && worstDeviation > limits.illegalDeviation) {
    reasons.push({
      code: 'stretch-over-limit',
      severity: STATUS.ILLEGAL,
      message: `最大拉伸偏差 ${(worstDeviation * 100).toFixed(1)}% 超过可接受上限 ${(limits.illegalDeviation * 100).toFixed(0)}%`,
    });
  } else if (stretchApplies && worstDeviation > limits.normalDeviation) {
    reasons.push({
      code: 'stretch-out-of-tolerance',
      severity: STATUS.CONFIRM,
      message: `最大拉伸偏差 ${(worstDeviation * 100).toFixed(1)}%，超过常规 ${(limits.normalDeviation * 100).toFixed(0)}%，需确认`,
    });
  }
  if (stretchApplies && zeroStretchHeight === null && worstDeviation > limits.normalDeviation) {
    reasons.push({
      code: 'width-mismatch',
      severity: STATUS.CONFIRM,
      message: `标签宽度 ${label.width.toFixed(2)} mm 在标贴带内没有零拉伸圆周（需半径 ${nominalRadius.toFixed(2)} mm）`,
    });
  }
  if (tabFlat < limits.minSeamAllowanceMm) {
    reasons.push({
      code: 'seam-allowance-small',
      severity: STATUS.CONFIRM,
      message: `周向接头余量 ${tabFlat.toFixed(2)} mm 低于建议 ${limits.minSeamAllowanceMm.toFixed(2)} mm`,
    });
  }

  let status = STATUS.NORMAL;
  for (const reason of reasons) {
    if (reason.severity === STATUS.ILLEGAL) status = STATUS.ILLEGAL;
    else if (reason.severity === STATUS.CONFIRM && status !== STATUS.ILLEGAL) status = STATUS.CONFIRM;
  }

  const samples = factors.map((factor) => ({
    height: round(factor.height, 4),
    radius: round(factor.radius, 4),
    circumference: round(2 * Math.PI * factor.radius, 4),
    horizontalFactor: round(factor.horizontalFactor, 6),
    verticalFactor: round(factor.verticalFactor, 6),
    slope: round(factor.slope, 6),
  }));

  return {
    schema: 'gsb2.bottle-label-analysis/v1',
    units: 'mm',
    status,
    reasons,
    tolerances: { ...limits },
    band: {
      bottom: round(bandBottom, 4),
      top: round(bandTop, 4),
      height: round(label.height, 4),
      insideBody,
      bodyHeight: round(bodyHeight, 4),
      coveredHeight: round(Math.max(0, sampleEnd - sampleStart), 4),
      overflowMm: round(Math.max(0, bandTop - bodyHeight), 4),
    },
    label: {
      width: round(label.width, 4),
      height: round(label.height, 4),
      seamAllowance: round(tabFlat, 4),
    },
    reference: {
      nominalRadius: round(nominalRadius, 4),
      zeroStretchHeight: zeroStretchHeight === null ? null : round(zeroStretchHeight, 4),
      circumferenceAtZero: zeroStretchHeight === null
        ? null
        : round(2 * Math.PI * radiusAt(profile, zeroStretchHeight), 4),
      // >= 0 means the printed width fits exactly somewhere in the band.
      fitMarginMm: round(Math.max(label.width - circumferenceMax, circumferenceMin - label.width), 4),
    },
    circumference: {
      min: round(circumferenceMin, 4),
      max: round(circumferenceMax, 4),
      minHeight: round(minRadiusHeight, 4),
      maxHeight: round(maxRadiusHeight, 4),
      variation: round(maxR / minR, 6),
    },
    stretch: {
      horizontal: {
        minFactor: round(hMin.horizontalFactor, 6),
        maxFactor: round(hMax.horizontalFactor, 6),
        minDeviation: round(hMin.horizontalFactor - 1, 6),
        maxDeviation: round(hMax.horizontalFactor - 1, 6),
        minHeight: round(hMin.height, 4),
        maxHeight: round(hMax.height, 4),
      },
      vertical: {
        minFactor: round(vMin.verticalFactor, 6),
        maxFactor: round(vMax.verticalFactor, 6),
        minDeviation: round(vMin.verticalFactor - 1, 6),
        maxDeviation: round(vMax.verticalFactor - 1, 6),
        maxHeight: round(vMax.height, 4),
        maxSlopeRadians: round(Math.max(...factors.map((f) => Math.abs(f.slope))), 6),
        maxSlopeDegrees: round((Math.atan(Math.max(...factors.map((f) => Math.abs(f.slope)))) * 180) / Math.PI, 4),
      },
      worst: {
        deviation: round(worstDeviation, 6),
        height: round(worst.height, 4),
        axis: Math.abs(worst.horizontalDeviation) >= Math.abs(worst.verticalDeviation) ? 'horizontal' : 'vertical',
      },
      signed: {
        min: round(Math.min(...factors.map((f) => Math.min(f.horizontalDeviation, f.verticalDeviation))), 6),
        max: round(Math.max(...factors.map((f) => Math.max(f.horizontalDeviation, f.verticalDeviation))), 6),
      },
    },
    seam: {
      startAngle: round(start, 6),
      startAngleDegrees: round((start * 180) / Math.PI, 4),
      wrapAngle: round(2 * Math.PI, 6),
      wrapTurns: 1,
      overlapAngle: round(seamOverlapAngle, 6),
      overlapDegrees: round((seamOverlapAngle * 180) / Math.PI, 4),
      tab: {
        flatWidth: round(tabFlat, 4),
        minSurfaceWidth: round(tabFlat * hMin.horizontalFactor, 4),
        maxSurfaceWidth: round(tabFlat * hMax.horizontalFactor, 4),
        widthVariationMm: round(tabFlat * (hMax.horizontalFactor - hMin.horizontalFactor), 4),
        widthVariationPercent: round((hMax.horizontalFactor - hMin.horizontalFactor) * 100, 4),
        minStretchFactor: round(hMin.horizontalFactor, 6),
        maxStretchFactor: round(hMax.horizontalFactor, 6),
      },
      // The mapping is periodic in u, so the two artwork edges land on the
      // same physical meridian at every height; residual is reported for audit.
      continuity: 0,
    },
    samples,
  };
}

/** Alias kept for readability at call sites. */
export function buildPlacement(options = {}) {
  return placeLabel(options);
}
