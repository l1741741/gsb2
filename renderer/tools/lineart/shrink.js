// Two shrink modes over a crop of straight-alpha RGBA.
//
// Plain mode is a pure Kaiser-windowed resample: smooth, slightly soft, and
// prone to dropping sub-pixel lines below a connectivity threshold because a
// windowed sinc has negative lobes.
//
// Line-preserving mode adds back only the coverage the plain filter lost near
// real ink:
//
//   correction = gain * max(0, boxCoverage - plainAlpha)
//
// `boxCoverage` is the exact area-weighted mean of source alpha over the output
// pixel's footprint (footprints tile the source, so it is computed by
// distributing each source pixel's unit area to the one or two target cells it
// overlaps). For smooth content — soft shadows, airbrushed washes, gradients —
// the box mean and the Kaiser result agree closely, so the correction is
// approximately zero and the gradient is untouched. For a thin stroke, the box
// mean keeps the stroke's energy while the Kaiser result dips, so the
// correction restores exactly the lost coverage and nothing more. There is no
// thresholding anywhere, so a soft edge stays a ramp rather than becoming a
// hard step.
//
// Eligibility is still gated by source ink: a footprint is corrected only when
// at least one source pixel under it reaches inkThreshold. That keeps the pass
// off faint shadows even if their gradient happens to have detail.
//
// Colour is resampled premultiplied and divided back out, so transparent pixels
// can never bleed stored RGB into the result; output RGB is zeroed wherever the
// output alpha is zero.

import { buildKernel, resamplePlane } from './resample.js';

export const DEFAULT_SHRINK = Object.freeze({
  filter: 'kaiser',
  kaiserAlpha: 4.5,
  // Extra footprint margin in source pixels when the ink gate looks for solid
  // ink. Zero means "only pixels the output footprint actually covers".
  lineBand: 0,
  // Fraction of lost coverage that is restored, 0..1. 1 restores the exact
  // area mean inside the ink band.
  lineGain: 1,
  // Minimum source peak alpha for a footprint to count as ink. Shadows and
  // translucent washes stay below it and keep their ramp. Must be well above
  // the connectivity threshold used for break detection (default 0.35); an
  // antialiased stroke edge has peak alpha near that threshold and would
  // otherwise be lifted, changing where the stroke crosses the threshold.
  inkThreshold: 0.62,
  // Output RGB for corrected pixels is taken from the most opaque source pixel
  // only when it reaches this; otherwise the resampled colour is kept.
  solidAlpha: 0.6,
  maxAlpha: 1,
});

export function resolveShrinkOptions(overrides = {}) {
  const options = { ...DEFAULT_SHRINK, ...overrides };
  if (options.filter !== 'kaiser') throw new RangeError('filter must be "kaiser"');
  for (const key of ['kaiserAlpha', 'lineBand', 'lineGain', 'inkThreshold', 'solidAlpha', 'maxAlpha']) {
    if (!Number.isFinite(options[key])) throw new TypeError(`${key} must be a finite number`);
  }
  if (options.kaiserAlpha <= 0) throw new RangeError('kaiserAlpha must be positive');
  if (options.lineBand < 0) throw new RangeError('lineBand must be non-negative');
  if (options.lineGain < 0 || options.lineGain > 1) throw new RangeError('lineGain must be in [0, 1]');
  if (options.inkThreshold <= 0 || options.inkThreshold > 1) {
    throw new RangeError('inkThreshold must be in (0, 1]');
  }
  if (options.solidAlpha <= 0 || options.solidAlpha > 1) throw new RangeError('solidAlpha must be in (0, 1]');
  if (options.maxAlpha <= 0 || options.maxAlpha > 1) throw new RangeError('maxAlpha must be in (0, 1]');
  return options;
}

function clamp01(value) {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

function quantise(value) {
  return Math.round(clamp01(value) * 255);
}

// Exact area-weighted box mean of a source plane over target footprints.
// Output pixel (ox, oy) covers source rectangle [ox/sx, (ox+1)/sx] x
// [oy/sy, (oy+1)/sy]. Footprints tile the source, so contracting each source
// pixel onto the target cells it overlaps and dividing by the (clamped) cell
// area yields the true mean. Cost is O(source pixels), independent of ratio.
export function boxCoverage(source, sourceWidth, sourceHeight, scaleX, scaleY) {
  const targetWidth = Math.round(sourceWidth * scaleX);
  const targetHeight = Math.round(sourceHeight * scaleY);
  const sums = new Float64Array(targetWidth * targetHeight);
  const areas = new Float64Array(targetWidth * targetHeight);
  for (let y = 0; y < sourceHeight; y += 1) {
    const top = y * scaleY;
    const bottom = (y + 1) * scaleY;
    const y0 = Math.min(targetHeight - 1, Math.floor(top));
    const y1 = Math.min(targetHeight - 1, Math.floor(bottom - 1e-9));
    const rowWeights = y0 === y1
      ? [[y0, Math.min(bottom, y0 + 1) - Math.max(top, y0)]]
      : [
        [y0, Math.min(bottom, y0 + 1) - Math.max(top, y0)],
        [y1, Math.min(bottom, y1 + 1) - Math.max(top, y1)],
      ];
    for (let x = 0; x < sourceWidth; x += 1) {
      const value = source[y * sourceWidth + x];
      const left = x * scaleX;
      const right = (x + 1) * scaleX;
      const x0 = Math.min(targetWidth - 1, Math.floor(left));
      const x1 = Math.min(targetWidth - 1, Math.floor(right - 1e-9));
      const columnWeights = x0 === x1
        ? [[x0, Math.min(right, x0 + 1) - Math.max(left, x0)]]
        : [
          [x0, Math.min(right, x0 + 1) - Math.max(left, x0)],
          [x1, Math.min(right, x1 + 1) - Math.max(left, x1)],
        ];
      for (const [cx, weightX] of columnWeights) {
        if (weightX <= 0) continue;
        for (const [cy, weightY] of rowWeights) {
          if (weightY <= 0) continue;
          const weight = weightX * weightY;
          sums[cy * targetWidth + cx] += value * weight;
          areas[cy * targetWidth + cx] += weight;
        }
      }
    }
  }
  const output = new Float32Array(targetWidth * targetHeight);
  for (let i = 0; i < output.length; i += 1) output[i] = areas[i] > 0 ? sums[i] / areas[i] : 0;
  return { values: output, width: targetWidth, height: targetHeight };
}

// Peak source alpha under one output footprint plus an optional source-pixel
// margin, clamped to the crop.
function peakInFootprint(alpha, width, height, scaleX, scaleY, ox, oy, margin) {
  const left = Math.max(0, Math.floor(ox / scaleX - margin));
  const top = Math.max(0, Math.floor(oy / scaleY - margin));
  const right = Math.min(width - 1, Math.ceil((ox + 1) / scaleX + margin) - 1);
  const bottom = Math.min(height - 1, Math.ceil((oy + 1) / scaleY + margin) - 1);
  let peak = 0;
  for (let y = top; y <= bottom; y += 1) {
    const row = y * width;
    for (let x = left; x <= right; x += 1) {
      const value = alpha[row + x];
      if (value > peak) peak = value;
    }
  }
  return peak;
}

function strongestColour(source, width, height, alpha, scaleX, scaleY, ox, oy, margin, threshold) {
  const left = Math.max(0, Math.floor(ox / scaleX - margin));
  const top = Math.max(0, Math.floor(oy / scaleY - margin));
  const right = Math.min(width - 1, Math.ceil((ox + 1) / scaleX + margin) - 1);
  const bottom = Math.min(height - 1, Math.ceil((oy + 1) / scaleY + margin) - 1);
  let bestIndex = -1;
  let bestAlpha = threshold;
  for (let y = top; y <= bottom; y += 1) {
    const row = y * width;
    for (let x = left; x <= right; x += 1) {
      const index = row + x;
      if (alpha[index] > bestAlpha) {
        bestAlpha = alpha[index];
        bestIndex = index;
      }
    }
  }
  if (bestIndex < 0) return null;
  const offset = bestIndex * 4;
  return [source[offset], source[offset + 1], source[offset + 2]];
}

function dilateMask(mask, width, height, radius) {
  if (radius <= 0) return Uint8Array.from(mask);
  let current = Uint8Array.from(mask);
  for (let step = 0; step < radius; step += 1) {
    const next = new Uint8Array(width * height);
    let changed = false;
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const index = y * width + x;
        if (current[index]) {
          next[index] = 1;
          continue;
        }
        if ((x > 0 && current[index - 1]) || (x + 1 < width && current[index + 1])
          || (y > 0 && current[index - width]) || (y + 1 < height && current[index + width])) {
          next[index] = 1;
          changed = true;
        }
      }
    }
    current = next;
    if (!changed) break;
  }
  return current;
}

function resampleMask(mask, sourceWidth, sourceHeight, targetWidth, targetHeight, kernelX, kernelY) {
  const plane = new Float32Array(mask.length);
  for (let i = 0; i < mask.length; i += 1) plane[i] = mask[i] ? 1 : 0;
  const result = resamplePlane(plane, sourceWidth, sourceHeight, targetWidth, targetHeight, kernelX, kernelY);
  const output = new Uint8Array(result.length);
  let any = false;
  for (let i = 0; i < result.length; i += 1) {
    if (result[i] >= 0.5) {
      output[i] = 1;
      any = true;
    }
  }
  return any ? output : null;
}

/**
 * Shrinks a source crop to the requested target size.
 *
 * @param {{width:number,height:number,data:Uint8Array}} crop straight-alpha RGBA
 * @param {number} targetWidth
 * @param {number} targetHeight
 * @param {{protect?:Uint8Array|null, ignore?:Uint8Array|null}} regionMasks
 *   Crop-resolution 0/1 masks. Protect forces the correction on (useful for
 *   artwork whose peak stays below inkThreshold); ignore suppresses it. Protect
 *   wins on overlap.
 * @param {object} overrides
 */
export function shrinkCrop(crop, targetWidth, targetHeight, regionMasks = {}, overrides = {}) {
  const options = resolveShrinkOptions(overrides);
  const { width: sourceWidth, height: sourceHeight, data: source } = crop;
  if (!Number.isInteger(targetWidth) || !Number.isInteger(targetHeight)
    || targetWidth <= 0 || targetHeight <= 0) {
    throw new RangeError('target size must be positive integers');
  }
  const scaleX = targetWidth / sourceWidth;
  const scaleY = targetHeight / sourceHeight;
  const kernelX = buildKernel(scaleX, options.kaiserAlpha);
  const kernelY = buildKernel(scaleY, options.kaiserAlpha);
  const targetPixels = targetWidth * targetHeight;
  const sourcePixels = sourceWidth * sourceHeight;

  const alpha = new Float32Array(sourcePixels);
  const premulR = new Float32Array(sourcePixels);
  const premulG = new Float32Array(sourcePixels);
  const premulB = new Float32Array(sourcePixels);
  for (let i = 0; i < sourcePixels; i += 1) {
    const a = source[i * 4 + 3] / 255;
    alpha[i] = a;
    premulR[i] = (source[i * 4] / 255) * a;
    premulG[i] = (source[i * 4 + 1] / 255) * a;
    premulB[i] = (source[i * 4 + 2] / 255) * a;
  }

  const plainAlpha = resamplePlane(alpha, sourceWidth, sourceHeight, targetWidth, targetHeight, kernelX, kernelY);
  const plainR = resamplePlane(premulR, sourceWidth, sourceHeight, targetWidth, targetHeight, kernelX, kernelY);
  const plainG = resamplePlane(premulG, sourceWidth, sourceHeight, targetWidth, targetHeight, kernelX, kernelY);
  const plainB = resamplePlane(premulB, sourceWidth, sourceHeight, targetWidth, targetHeight, kernelX, kernelY);

  const plain = new Uint8Array(targetPixels * 4);
  for (let i = 0; i < targetPixels; i += 1) {
    const a = clamp01(plainAlpha[i]);
    const byte = quantise(a);
    plain[i * 4 + 3] = byte;
    if (byte === 0) continue;
    const safe = a <= 1e-6 ? 1 : a;
    plain[i * 4] = quantise(plainR[i] / safe);
    plain[i * 4 + 1] = quantise(plainG[i] / safe);
    plain[i * 4 + 2] = quantise(plainB[i] / safe);
  }

  const box = boxCoverage(alpha, sourceWidth, sourceHeight, scaleX, scaleY);
  // boxCoverage derives dimensions by rounding, so verify against the exact
  // target requested by the caller instead of trusting the round trip.
  if (box.width !== targetWidth || box.height !== targetHeight) {
    throw new RangeError('box coverage size mismatch');
  }

  // Region masks are resampled at target resolution. Protect is dilated by one
  // source pixel first, so a hairline protection still covers the output
  // sample it was drawn over.
  const protect = regionMasks.protect
    ? resampleMask(dilateMask(regionMasks.protect, sourceWidth, sourceHeight, 1),
      sourceWidth, sourceHeight, targetWidth, targetHeight, kernelX, kernelY)
    : null;
  const ignore = regionMasks.ignore
    ? resampleMask(regionMasks.ignore, sourceWidth, sourceHeight, targetWidth, targetHeight, kernelX, kernelY)
    : null;

  const output = new Uint8Array(targetPixels * 4);
  const lineMask = new Uint8Array(targetPixels);
  const sharpenedAlpha = new Float32Array(targetPixels);
  let liftedPixels = 0;
  let liftedCoverage = 0;
  let faintLiftedPixels = 0;
  let faintLiftedCoverage = 0;

  for (let oy = 0; oy < targetHeight; oy += 1) {
    for (let ox = 0; ox < targetWidth; ox += 1) {
      const index = oy * targetWidth + ox;
      const base = clamp01(plainAlpha[index]);
      const inProtect = protect ? protect[index] === 1 : false;
      const inIgnore = ignore ? ignore[index] === 1 : false;
      let value = base;
      let lifted = false;

      if (inProtect || !inIgnore) {
        const peak = peakInFootprint(alpha, sourceWidth, sourceHeight, scaleX, scaleY, ox, oy, options.lineBand);
        const eligible = inProtect ? peak > 0.05 : peak >= options.inkThreshold;
        if (eligible) {
          const restored = box.values[index];
          // Only ever add coverage the plain filter lost relative to the true
          // area mean. Where the plain result already meets or exceeds the
          // area mean (Kaiser negative-lobe overshoot), leave it alone: the
          // pixel is not under-covered and lifting it would invent contrast.
          // Edge-clip pixels whose true coverage is tiny therefore stay faint
          // rather than becoming isolated specks.
          const lost = Math.max(0, restored - base);
          if (lost > 1 / 1024) {
            value = Math.min(options.maxAlpha, base + options.lineGain * lost);
            lifted = value > base + 1 / 1024;
            if (lifted && peak < options.inkThreshold) {
              faintLiftedPixels += 1;
              faintLiftedCoverage += value - base;
            }
          }
        }
      }

      sharpenedAlpha[index] = value;
      const byte = quantise(value);
      output[index * 4 + 3] = byte;
      if (byte === 0) continue;

      if (lifted) {
        // Take the stroke's own hue from the most opaque source pixel under
        // this footprint, rather than the blurred mix of ink and empty space.
        const colour = strongestColour(source, sourceWidth, sourceHeight, alpha, scaleX, scaleY, ox, oy,
          options.lineBand, Math.min(options.solidAlpha, options.inkThreshold));
        if (colour) {
          output[index * 4] = colour[0];
          output[index * 4 + 1] = colour[1];
          output[index * 4 + 2] = colour[2];
        } else {
          const safe = base <= 1e-6 ? 1 : base;
          output[index * 4] = quantise(plainR[index] / safe);
          output[index * 4 + 1] = quantise(plainG[index] / safe);
          output[index * 4 + 2] = quantise(plainB[index] / safe);
        }
        lineMask[index] = 1;
        liftedPixels += 1;
        liftedCoverage += value - base;
      } else {
        const safe = base <= 1e-6 ? 1 : base;
        output[index * 4] = quantise(plainR[index] / safe);
        output[index * 4 + 1] = quantise(plainG[index] / safe);
        output[index * 4 + 2] = quantise(plainB[index] / safe);
      }
    }
  }

  for (let i = 0; i < targetPixels; i += 1) {
    if (output[i * 4 + 3] === 0) {
      output[i * 4] = 0;
      output[i * 4 + 1] = 0;
      output[i * 4 + 2] = 0;
    }
  }

  return {
    width: targetWidth,
    height: targetHeight,
    data: output,
    plain,
    plainAlpha,
    boxAlpha: box.values,
    sharpenedAlpha,
    protectMask: protect,
    ignoreMask: ignore,
    lineMask,
    stats: {
      liftedPixels,
      liftedCoverage,
      faintLiftedPixels,
      faintLiftedCoverage,
      revertedPixels: 0,
      maxAlpha: maxByte(output, 3),
      plainMaxAlpha: maxByte(plain, 3),
      options,
    },
  };
}

function maxByte(bytes, channel) {
  let max = 0;
  for (let i = channel; i < bytes.length; i += 4) if (bytes[i] > max) max = bytes[i];
  return max;
}
