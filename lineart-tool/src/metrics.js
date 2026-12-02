// Objective measurements reported alongside the images.
//
// Every metric is computed in *source* space terms where possible, using the
// same alignment mapping as the resampler, so a number in the report always
// refers to pixels a reviewer can locate with the alignment formulas.

import { resampleScalar } from './resample.js';

function mean(values) {
  if (!values.length) return 0;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

function percentile(values, q) {
  if (!values.length) return 0;
  const sorted = Float64Array.from(values).sort();
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(q * sorted.length)))];
}

/**
 * How much of the source line core survives the shrink.
 *
 * For every source pixel labelled `core`, look at the output bin its centre
 * maps to and record alpha. Thin lines are expected to be fainter than
 * opaque, so this is a relative comparison between the ordinary and protected
 * results, reported per mode and as a lift.
 */
export function lineRetention(core, sourceWidth, sourceHeight, images, alignment) {
  const result = {};
  for (const [name, image] of Object.entries(images)) {
    const values = [];
    for (let y = 0; y < sourceHeight; y += 1) {
      for (let x = 0; x < sourceWidth; x += 1) {
        if (!core[y * sourceWidth + x]) continue;
        const bin = alignment.mapPixel(x, y);
        values.push(image.data[(bin.y * image.width + bin.x) * 4 + 3] / 255);
      }
    }
    const faint = values.filter((v) => v < 0.2).length;
    result[name] = {
      samples: values.length,
      meanAlpha: mean(values),
      p10Alpha: percentile(values, 0.1),
      p50Alpha: percentile(values, 0.5),
      faintFraction: values.length ? faint / values.length : 0,
    };
  }
  if (result.average && result.protected) {
    result.lift = {
      meanAlpha: result.protected.meanAlpha - result.average.meanAlpha,
      p10Alpha: result.protected.p10Alpha - result.average.p10Alpha,
      faintFraction: result.protected.faintFraction - result.average.faintFraction,
    };
  }
  return result;
}

/**
 * Soft-shadow preservation. A source pixel qualifies only when it is soft (not
 * a line core) and farther than `supportRadius` from the nearest core. The
 * check is done per *output bin*: a bin is eligible only if every source pixel
 * that maps into it qualifies. One bin can hold both a soft pixel and a line
 * pixel when the shrink ratio is aggressive; such a mixed bin is legitimately
 * allowed to change because the line dominates it, so it is counted separately
 * instead of being reported as a soft-shadow regression.
 */
export function softIntegrity(soft, distanceToCore, sourceWidth, sourceHeight, average, protectedImage, alignment, {
  supportRadius = 2,
} = {}) {
  const binCount = average.width * average.height;
  const binEligible = new Uint8Array(binCount).fill(1);
  const binTouchedByLine = new Uint8Array(binCount);

  for (let y = 0; y < sourceHeight; y += 1) {
    for (let x = 0; x < sourceWidth; x += 1) {
      const i = y * sourceWidth + x;
      const bin = alignment.mapPixel(x, y);
      const key = bin.y * average.width + bin.x;
      const nearLine = !soft[i] || distanceToCore[i] <= supportRadius;
      if (nearLine) {
        binEligible[key] = 0;
        binTouchedByLine[key] = 1;
      }
    }
  }

  let samples = 0;
  let changed = 0;
  let maxDelta = 0;
  let sumDelta = 0;
  let mixedBins = 0;
  for (let key = 0; key < binCount; key += 1) {
    if (binTouchedByLine[key]) {
      mixedBins += 1;
      continue;
    }
    if (!binEligible[key]) continue;
    samples += 1;
    const p = key * 4;
    const a = average.data[p + 3];
    const b = protectedImage.data[p + 3];
    if (a === b) continue;
    changed += 1;
    const delta = Math.abs(a - b) / 255;
    sumDelta += delta;
    if (delta > maxDelta) maxDelta = delta;
  }

  return {
    samples,
    changedPixels: changed,
    changedFraction: samples ? changed / samples : 0,
    maxAlphaDelta: maxDelta,
    meanAlphaDelta: samples ? sumDelta / samples : 0,
    mixedBinsWithLine: mixedBins,
  };
}

/**
 * Count pixels that are fully transparent but carry non-zero RGB. A correct
 * output must report 0.
 */
export function hiddenUndercolour(image) {
  const { data } = image;
  let count = 0;
  let maxComponent = 0;
  for (let p = 0; p < data.length; p += 4) {
    if (data[p + 3] !== 0) continue;
    const m = Math.max(data[p], data[p + 1], data[p + 2]);
    if (m > 0) {
      count += 1;
      if (m > maxComponent) maxComponent = m;
    }
  }
  return { transparentPixelsWithRgb: count, maxRgbComponent: maxComponent };
}

/** Alpha sum and bounding box of all non-empty pixels. */
export function alphaSummary(image) {
  const { width, height, data } = image;
  let sum = 0;
  let nonZero = 0;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const a = data[(y * width + x) * 4 + 3];
      if (a === 0) continue;
      sum += a / 255;
      nonZero += 1;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
  }
  return {
    nonZeroPixels: nonZero,
    meanAlpha: sum / (width * height),
    contentBounds: nonZero ? { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 } : null,
  };
}

/** Where the protected result differs from the ordinary result. */
export function differenceSummary(average, protectedImage) {
  const { width, height } = average;
  let changed = 0;
  let sumAbs = 0;
  const values = [];
  for (let i = 0; i < width * height; i += 1) {
    const p = i * 4;
    const delta = Math.abs(protectedImage.data[p + 3] - average.data[p + 3]) / 255;
    if (delta > 1 / 255) {
      changed += 1;
      sumAbs += delta;
    }
    values.push(delta);
  }
  return {
    changedPixels: changed,
    changedFraction: changed / (width * height),
    meanAbsAlphaDelta: sumAbs / (width * height),
    maxAbsAlphaDelta: values.reduce((m, v) => Math.max(m, v), 0),
    p95AbsAlphaDelta: percentile(values, 0.95),
  };
}

/**
 * Magnify a protection-weight map into output space and return the fraction of
 * changed output pixels that coincide with protection. Should be 1.0: the line
 * path must never alter a pixel outside the protected band.
 */
export function protectionLocality(weights, sourceWidth, sourceHeight, average, protectedImage, alignment) {
  const { width, height } = average;
  const weightOut = resampleScalar(weights, sourceWidth, sourceHeight, width, height);
  let changed = 0;
  let changedProtected = 0;
  let changedOutside = 0;
  for (let i = 0; i < width * height; i += 1) {
    const p = i * 4;
    if (average.data[p + 3] === protectedImage.data[p + 3]
      && average.data[p] === protectedImage.data[p]
      && average.data[p + 1] === protectedImage.data[p + 1]
      && average.data[p + 2] === protectedImage.data[p + 2]) continue;
    changed += 1;
    if (weightOut[i] > 0.001) changedProtected += 1;
    else changedOutside += 1;
  }
  return {
    changedPixels: changed,
    changedInsideProtection: changedProtected,
    changedOutsideProtection: changedOutside,
    locality: changed ? changedProtected / changed : 1,
    outputWeightCoverage: weightOut.reduce((sum, w) => sum + (w > 0.001 ? 1 : 0), 0) / (width * height),
  };
}
