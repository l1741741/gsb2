// Connectivity checks that find breaks introduced by shrinking.
//
// The rule is deliberately asymmetric: a break is only reported when one
// component in the SOURCE maps into two or more components in the OUTPUT.
// Strokes that were already separate in the source can therefore never be
// reported — an intentionally dashed line produces no false positive. Ignore
// regions suppress reports whose line passes through them, so deliberate cuts
// stay quiet too.

export const DEFAULT_CONNECTIVITY = Object.freeze({
  alphaThreshold: 0.35,
  // Components below this source extent are dust; ignored on both sides.
  minSourcePixels: 6,
  minOutputPixels: 2,
  // Output fragments receiving less than this share of the source component
  // are rounding slivers, not real splits.
  minShare: 0.04,
  connectivity: 8,
});

export function resolveConnectivityOptions(overrides = {}) {
  const options = { ...DEFAULT_CONNECTIVITY, ...overrides };
  if (!Number.isFinite(options.alphaThreshold) || options.alphaThreshold <= 0 || options.alphaThreshold >= 1) {
    throw new RangeError('alphaThreshold must be in (0, 1)');
  }
  for (const key of ['minSourcePixels', 'minOutputPixels']) {
    if (!Number.isInteger(options[key]) || options[key] < 1) {
      throw new RangeError(`${key} must be a positive integer`);
    }
  }
  if (!Number.isFinite(options.minShare) || options.minShare < 0 || options.minShare >= 1) {
    throw new RangeError('minShare must be in [0, 1)');
  }
  if (options.connectivity !== 4 && options.connectivity !== 8) {
    throw new RangeError('connectivity must be 4 or 8');
  }
  return options;
}

export function maskFromAlpha(rgba, threshold) {
  const mask = new Uint8Array(rgba.length / 4);
  for (let i = 0; i < mask.length; i += 1) mask[i] = rgba[i * 4 + 3] / 255 >= threshold ? 1 : 0;
  return mask;
}

// Iterative 4- or 8-connected flood fill. Returns 1-based labels (0 is
// background) plus per-label pixel counts, bounds and centroids.
export function labelComponents(mask, width, height, connectivity = 8) {
  const labels = new Int32Array(width * height);
  const components = [];
  const offsets = connectivity === 8
    ? [[-1, -1], [0, -1], [1, -1], [-1, 0], [1, 0], [-1, 1], [0, 1], [1, 1]]
    : [[0, -1], [-1, 0], [1, 0], [0, 1]];
  const stack = new Int32Array(width * height);
  let nextLabel = 0;
  for (let start = 0; start < mask.length; start += 1) {
    if (!mask[start] || labels[start]) continue;
    nextLabel += 1;
    labels[start] = nextLabel;
    let top = 1;
    stack[0] = start;
    let pixels = 0;
    let sumX = 0;
    let sumY = 0;
    let minX = width;
    let minY = height;
    let maxX = -1;
    let maxY = -1;
    while (top > 0) {
      top -= 1;
      const index = stack[top];
      const x = index % width;
      const y = (index - x) / width;
      pixels += 1;
      sumX += x;
      sumY += y;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      for (const [dx, dy] of offsets) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
        const neighbour = ny * width + nx;
        if (mask[neighbour] && !labels[neighbour]) {
          labels[neighbour] = nextLabel;
          stack[top] = neighbour;
          top += 1;
        }
      }
    }
    components.push({
      label: nextLabel,
      pixels,
      minX,
      minY,
      maxX,
      maxY,
      centroidX: sumX / pixels,
      centroidY: sumY / pixels,
    });
  }
  return { labels, components };
}

/**
 * Finds source components that split into multiple output components.
 *
 * @param {object} input
 * @param {Int32Array} input.sourceLabels labels over the source crop
 * @param {Array} input.sourceComponents from labelComponents
 * @param {Int32Array} input.outputLabels labels over the output image
 * @param {Array} input.outputComponents from labelComponents
 * @param {number} input.sourceWidth
 * @param {number} input.sourceHeight
 * @param {number} input.outputWidth
 * @param {number} input.outputHeight
 * @param {Uint8Array|null} [input.ignoredMask] crop-resolution ignore mask
 * @param {object} [overrides]
 */
export function detectBreaks({
  sourceLabels,
  sourceComponents,
  outputLabels,
  outputComponents,
  sourceWidth,
  sourceHeight,
  outputWidth,
  outputHeight,
  ignoredMask = null,
}, overrides = {}) {
  const settings = resolveConnectivityOptions(overrides);
  if (sourceLabels.length !== sourceWidth * sourceHeight) throw new RangeError('source label size mismatch');
  if (outputLabels.length !== outputWidth * outputHeight) throw new RangeError('output label size mismatch');
  const scaleX = outputWidth / sourceWidth;
  const scaleY = outputHeight / sourceHeight;

  // sourceLabel -> outputLabel -> pixel count.
  // Source pixels are sampled by their centre, but each one is credited to
  // every target cell its full area overlaps. The plain and line masks can
  // therefore differ in a cell even when every line alpha is >= plain alpha:
  // a pixel sitting exactly on the threshold can cross it in one mask and not
  // the other. Counting by overlap instead of centre sampling removes that
  // artefact and makes the break test monotone in alpha.
  const mapping = new Map();
  for (let y = 0; y < sourceHeight; y += 1) {
    const top = y * scaleY;
    const bottom = (y + 1) * scaleY;
    const oy0 = Math.min(outputHeight - 1, Math.floor(top));
    const oy1 = Math.min(outputHeight - 1, Math.floor(bottom - 1e-9));
    const rowWeights = oy0 === oy1
      ? [[oy0, Math.min(bottom, oy0 + 1) - Math.max(top, oy0)]]
      : [
        [oy0, Math.min(bottom, oy0 + 1) - Math.max(top, oy0)],
        [oy1, Math.min(bottom, oy1 + 1) - Math.max(top, oy1)],
      ];
    for (let x = 0; x < sourceWidth; x += 1) {
      const sourceLabel = sourceLabels[y * sourceWidth + x];
      if (!sourceLabel) continue;
      const left = x * scaleX;
      const right = (x + 1) * scaleX;
      const ox0 = Math.min(outputWidth - 1, Math.floor(left));
      const ox1 = Math.min(outputWidth - 1, Math.floor(right - 1e-9));
      const columnWeights = ox0 === ox1
        ? [[ox0, Math.min(right, ox0 + 1) - Math.max(left, ox0)]]
        : [
          [ox0, Math.min(right, ox0 + 1) - Math.max(left, ox0)],
          [ox1, Math.min(right, ox1 + 1) - Math.max(left, ox1)],
        ];
      for (const [ox, weightX] of columnWeights) {
        if (weightX <= 0) continue;
        for (const [oy, weightY] of rowWeights) {
          if (weightY <= 0) continue;
          const outputLabel = outputLabels[oy * outputWidth + ox];
          if (!outputLabel) continue;
          const weight = weightX * weightY;
          let byOutput = mapping.get(sourceLabel);
          if (!byOutput) {
            byOutput = new Map();
            mapping.set(sourceLabel, byOutput);
          }
          byOutput.set(outputLabel, (byOutput.get(outputLabel) ?? 0) + weight);
        }
      }
    }
  }
  const breaks = [];
  for (const component of sourceComponents) {
    if (component.pixels < settings.minSourcePixels) continue;
    const byOutput = mapping.get(component.label);
    if (!byOutput || byOutput.size < 2) continue;
    if (ignoredMask) {
      // Any part of the line inside an ignore region means the split may be
      // intentional; stay quiet rather than guess.
      let ignored = false;
      for (let y = component.minY; y <= component.maxY && !ignored; y += 1) {
        for (let x = component.minX; x <= component.maxX; x += 1) {
          if (sourceLabels[y * sourceWidth + x] === component.label && ignoredMask[y * sourceWidth + x]) {
            ignored = true;
            break;
          }
        }
      }
      if (ignored) continue;
    }
    let total = 0;
    for (const count of byOutput.values()) total += count;
    const fragments = [];
    for (const [outputLabel, count] of byOutput) {
      const fragment = outputComponents[outputLabel - 1];
      if (!fragment || fragment.pixels < settings.minOutputPixels) continue;
      if (count / total < settings.minShare) continue;
      fragments.push({
        outputLabel,
        outputPixels: fragment.pixels,
        sourceShare: count / total,
        outputBounds: {
          x: fragment.minX,
          y: fragment.minY,
          width: fragment.maxX - fragment.minX + 1,
          height: fragment.maxY - fragment.minY + 1,
        },
        outputCentroid: {
          x: fragment.centroidX + 0.5,
          y: fragment.centroidY + 0.5,
        },
      });
    }
    if (fragments.length < 2) continue;
    fragments.sort((a, b) => b.outputPixels - a.outputPixels);
    breaks.push({
      sourceLabel: component.label,
      sourcePixels: component.pixels,
      sourceBounds: {
        x: component.minX,
        y: component.minY,
        width: component.maxX - component.minX + 1,
        height: component.maxY - component.minY + 1,
      },
      sourceCentroid: {
        x: (component.centroidX + 0.5) / scaleX,
        y: (component.centroidY + 0.5) / scaleY,
      },
      fragments,
    });
  }
  return { breaks, settings, brokenSourceLabels: new Set(breaks.map((entry) => entry.sourceLabel)) };
}

