// Connectivity quality assurance for a shrink result.
//
// Requirement 3: flag strokes that were connected in the source and became
// disconnected in the output, without flagging strokes that were already
// separate in the source. The method is deliberately source-anchored:
//
//   1. Threshold both images into ink masks. The *source* uses hysteresis, so
//      an anti-aliased fringe stays attached to its stroke while stray specks
//      do not become "ink". The *output* uses a single visibility floor: a
//      dip below that alpha reads as a gap on screen, which is exactly the
//      defect this pass must catch. Using hysteresis on both sides would
//      silently re-bridge faint gaps and hide the defect.
//   2. Label the output ink components once.
//   3. Label the source ink components.
//   4. A source component is a break candidate only if its pixels map into
//      two or more output components. Two strokes that were never connected
//      are different source components and can never produce this condition,
//      which is what prevents false positives on already-broken artwork.
//   5. The break is localised to the closest pair of output pixels belonging
//      to two different output components. The midpoint maps back to a small
//      source-space box an artist can inspect.
//
// A source component that maps to no output component at all is reported as
// `lost`, not as a `break`: nothing was split because nothing is visible.
// Output components that merge source strokes are reported as `merge`,
// informational only.

import { hysteresisMask, labelComponents } from './connectivity.js';
import { coverage } from './mask.js';

function bboxOf(pixels, width) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const i of pixels) {
    const x = i % width;
    const y = (i / width) | 0;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
}

function bboxFromIndices(indices, width) {
  if (!indices.length) return null;
  return bboxOf(indices, width);
}

function collectComponentPixels(labels, label) {
  const out = [];
  for (let i = 0; i < labels.length; i += 1) if (labels[i] === label) out.push(i);
  return out;
}

/**
 * Closest pair of pixels between two point sets, brute force but bounded by
 * the small output sizes this tool targets. Falls back to a subsample when a
 * component exceeds `sampleLimit` pixels.
 */
function closestPair(a, b, width, sampleLimit = 4000) {
  const reduce = (list) => {
    if (list.length <= sampleLimit) return list;
    const step = Math.ceil(list.length / sampleLimit);
    return list.filter((_, i) => i % step === 0);
  };
  const A = reduce(a);
  const B = reduce(b);
  let best = Infinity;
  let pair = null;
  for (const i of A) {
    const ax = i % width;
    const ay = (i / width) | 0;
    for (const j of B) {
      const dx = (j % width) - ax;
      const dy = ((j / width) | 0) - ay;
      const d = dx * dx + dy * dy;
      if (d < best) {
        best = d;
        pair = [i, j];
      }
    }
  }
  return { squaredDistance: best, pair };
}

/**
 * Map source ink pixels into output bins and report separations.
 *
 * @param {{width:number,height:number,data:Uint8Array}} source
 * @param {{width:number,height:number,data:Uint8Array}} output
 * @param {ReturnType<import('./alignment.js').createAlignment>} alignment
 * @param {object} [options]
 * @param {{strong?:number, weak?:number}} [options.sourceThresholds]
 * @param {number} [options.visibilityFloor] output alpha below which a stroke is not visible
 * @param {number} [options.minComponentPixels] output components smaller than this are ignored
 * @param {number} [options.minSeparationPixels] breaks closer than this are treated as touching
 */
export function analyzeConnectivity(source, output, alignment, {
  sourceThresholds = { strong: 0.5, weak: 0.06 },
  visibilityFloor = 0.25,
  minComponentPixels = 2,
  minSeparationPixels = 1,
} = {}) {
  if (!(visibilityFloor > 0 && visibilityFloor < 1)) {
    throw new RangeError('visibilityFloor must be between 0 and 1');
  }
  const { width: sw, height: sh } = source;
  const { width: ow, height: oh } = output;

  const sourceCover = coverage(source.data, sw, sh);
  const outputCover = coverage(output.data, ow, oh);
  const sourceMask = hysteresisMask(sourceCover, sw, sh, sourceThresholds).mask;
  // Single threshold on the output: faint valleys are visible gaps.
  const outputMask = new Uint8Array(ow * oh);
  for (let i = 0; i < outputMask.length; i += 1) {
    outputMask[i] = outputCover[i] >= visibilityFloor ? 1 : 0;
  }

  const sourceLabels = labelComponents(sourceMask, sw, sh);
  const outputLabels = labelComponents(outputMask, ow, oh);

  const outputBins = new Int32Array(sw * sh).fill(-1);
  const sourceToOutput = new Map();

  for (let sy = 0; sy < sh; sy += 1) {
    for (let sx = 0; sx < sw; sx += 1) {
      const si = sy * sw + sx;
      if (!sourceMask[si]) continue;
      const bin = alignment.mapPixel(sx, sy);
      const oi = bin.y * ow + bin.x;
      outputBins[si] = oi;
      if (!outputMask[oi]) continue;
      const sourceLabel = sourceLabels.labels[si];
      const outputLabel = outputLabels.labels[oi];
      if (outputLabel < 0) continue;
      if (!sourceToOutput.has(sourceLabel)) sourceToOutput.set(sourceLabel, new Set());
      sourceToOutput.get(sourceLabel).add(outputLabel);
    }
  }

  const outputPixelsByLabel = new Map();
  const pixelsFor = (label) => {
    if (!outputPixelsByLabel.has(label)) {
      outputPixelsByLabel.set(label, collectComponentPixels(outputLabels.labels, label));
    }
    return outputPixelsByLabel.get(label);
  };

  // --- Lost components -----------------------------------------------------
  const lost = [];
  for (let label = 0; label < sourceLabels.count; label += 1) {
    const mapped = sourceToOutput.get(label);
    if (mapped && [...mapped].some((outLabel) => outputLabels.sizes[outLabel] >= minComponentPixels)) continue;
    const pixels = collectComponentPixels(sourceLabels.labels, label);
    let peak = 0;
    let mass = 0;
    for (const i of pixels) {
      peak = Math.max(peak, sourceCover[i]);
      mass += sourceCover[i];
    }
    if (peak < sourceThresholds.strong || mass < 2) continue;
    const box = bboxFromIndices(pixels, sw) ?? { x: 0, y: 0, width: 0, height: 0 };
    const centre = alignment.mapPixel(
      Math.min(sw - 1, box.x + Math.floor(box.width / 2)),
      Math.min(sh - 1, box.y + Math.floor(box.height / 2)),
    );
    lost.push({
      kind: 'lost',
      source: box,
      outputPoint: centre,
      sourcePixels: pixels.length,
      peakCoverage: Math.round(peak * 1000) / 1000,
      message: 'a solid source stroke is no longer visible at this scale',
    });
  }

  // --- Break candidates ----------------------------------------------------
  const breaks = [];
  for (const [sourceLabel, labelSet] of sourceToOutput) {
    const labels = [...labelSet].filter((label) => outputLabels.sizes[label] >= minComponentPixels);
    if (labels.length < 2) continue;

    const sourcePixels = collectComponentPixels(sourceLabels.labels, sourceLabel);
    const sourceBox = bboxFromIndices(sourcePixels, sw);
    const componentBoxes = labels.map((label) => bboxFromIndices(pixelsFor(label), ow));
    const outputBox = bboxFromIndices(labels.flatMap((label) => pixelsFor(label)), ow);

    // Find the nearest pair of pixels from two different output components.
    // That pair spans the visual gap; report the midpoint between them.
    let best = { squaredDistance: Infinity, pair: null };
    for (let i = 0; i < labels.length; i += 1) {
      for (let j = i + 1; j < labels.length; j += 1) {
        const result = closestPair(pixelsFor(labels[i]), pixelsFor(labels[j]), ow);
        if (result.squaredDistance < best.squaredDistance) best = result;
      }
    }
    const separation = Math.sqrt(best.squaredDistance);
    if (separation < minSeparationPixels) continue; // they touch; not a visible break

    const [pixelA, pixelB] = best.pair ?? [null, null];
    let outputPoint = null;
    let sourcePoint = null;
    if (pixelA !== null && pixelB !== null) {
      const ax = pixelA % ow;
      const ay = (pixelA / ow) | 0;
      const bx = pixelB % ow;
      const by = (pixelB / ow) | 0;
      outputPoint = { x: Math.floor((ax + bx) / 2), y: Math.floor((ay + by) / 2) };
      const inverse = alignment.inversePoint(outputPoint.x, outputPoint.y);
      sourcePoint = {
        x: Math.round(Math.min(sw - 1, Math.max(0, inverse.x))),
        y: Math.round(Math.min(sh - 1, Math.max(0, inverse.y))),
      };
    }

    // A compact source-space box around the gap: cover the nearest output
    // pair expanded by one output pixel, mapped back to source.
    let gapBox = null;
    if (pixelA !== null && pixelB !== null) {
      const ax = pixelA % ow;
      const ay = (pixelA / ow) | 0;
      const bx = pixelB % ow;
      const by = (pixelB / ow) | 0;
      const minOutX = Math.min(ax, bx);
      const minOutY = Math.min(ay, by);
      const maxOutX = Math.max(ax, bx);
      const maxOutY = Math.max(ay, by);
      const inv0 = alignment.inversePoint(minOutX - 1, minOutY - 1);
      const inv1 = alignment.inversePoint(maxOutX + 1, maxOutY + 1);
      const left = Math.max(0, Math.floor(inv0.x));
      const top = Math.max(0, Math.floor(inv0.y));
      const right = Math.min(sw, Math.ceil(inv1.x) + 1);
      const bottom = Math.min(sh, Math.ceil(inv1.y) + 1);
      gapBox = {
        x: left,
        y: top,
        width: Math.max(1, right - left),
        height: Math.max(1, bottom - top),
      };
    }

    breaks.push({
      kind: 'break',
      source: gapBox ?? sourceBox,
      strokeBounds: sourceBox,
      output: outputBox,
      sourcePoint,
      outputPoint,
      separationPixels: Math.round(separation * 100) / 100,
      sourceComponents: 1,
      outputComponents: labels.map((label, index) => ({
        label,
        size: outputLabels.sizes[label],
        bbox: componentBoxes[index],
        peakAlpha: Math.round(peakAlphaOf(pixelsFor(label), outputCover) * 1000) / 1000,
      })),
      message: 'stroke was connected in the source but is split by a visible gap after shrinking',
    });
  }

  // --- Merges (informational) ---------------------------------------------
  const outputToSources = new Map();
  for (const [sourceLabel, labels] of sourceToOutput) {
    for (const label of labels) {
      if (!outputToSources.has(label)) outputToSources.set(label, new Set());
      outputToSources.get(label).add(sourceLabel);
    }
  }
  const merges = [];
  for (const [label, sources] of outputToSources) {
    if (sources.size < 2 || outputLabels.sizes[label] < minComponentPixels) continue;
    merges.push({
      kind: 'merge',
      output: {
        label,
        size: outputLabels.sizes[label],
        bbox: bboxFromIndices(pixelsFor(label), ow),
      },
      sourceComponents: sources.size,
      message: 'separate source strokes touch in the output at this scale (informational)',
    });
  }

  const sourceInkPixels = sourceMask.reduce((sum, v) => sum + v, 0);
  const outputInkPixels = outputMask.reduce((sum, v) => sum + v, 0);
  return {
    breaks,
    lost,
    merges,
    sourceComponents: sourceLabels.count,
    outputComponents: outputLabels.count,
    summary: {
      breakCount: breaks.length,
      lostCount: lost.length,
      mergeCount: merges.length,
      visibilityFloor,
      sourceInkPixels,
      sourceInkRatio: sourceInkPixels / (sw * sh),
      outputInkPixels,
      outputInkRatio: outputInkPixels / (ow * oh),
      sourceComponents: sourceLabels.count,
      outputComponents: outputLabels.count,
    },
  };
}

function peakAlphaOf(pixels, cover) {
  let peak = 0;
  for (const i of pixels) if (cover[i] > peak) peak = cover[i];
  return peak;
}

/**
 * Draw QA markers over an output image so a reviewer can see where the report
 * points. Markers replace pixels with a high-contrast ring; the image is
 * returned as a copy, never mutated.
 *
 * @param {{width:number,height:number,data:Uint8Array}} image
 * @param {{breaks?:object[], lost?:object[], merges?:object[]}} report
 */
export function annotateReport(image, report, { radius = 4 } = {}) {
  const { width, height, data } = image;
  const out = new Uint8Array(data);
  const put = (x, y, [r, g, b]) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return;
    const p = (y * width + x) * 4;
    out[p] = r;
    out[p + 1] = g;
    out[p + 2] = b;
    out[p + 3] = 255;
  };
  const ring = (cx, cy, r, colour) => {
    const steps = Math.max(24, Math.ceil(r * 10));
    for (let i = 0; i < steps; i += 1) {
      const angle = (i / steps) * Math.PI * 2;
      const x = Math.round(cx + Math.cos(angle) * r);
      const y = Math.round(cy + Math.sin(angle) * r);
      for (let oy = 0; oy <= 1; oy += 1) for (let ox = 0; ox <= 1; ox += 1) put(x + ox, y + oy, colour);
    }
  };
  const cross = (cx, cy, size, colour) => {
    for (let d = -size; d <= size; d += 1) {
      put(cx + d, cy, colour);
      put(cx, cy + d, colour);
    }
  };

  const markerPoint = (item) => {
    if (item.outputPoint) return item.outputPoint;
    if (!item.output) return null;
    return {
      x: Math.round(item.output.x + item.output.width / 2),
      y: Math.round(item.output.y + item.output.height / 2),
    };
  };

  for (const item of report.breaks ?? []) {
    const p = markerPoint(item);
    if (!p) continue;
    ring(p.x, p.y, radius, [255, 40, 40]);
    cross(p.x, p.y, 2, [255, 230, 40]);
  }
  for (const item of report.lost ?? []) {
    const p = markerPoint(item);
    if (!p) continue;
    ring(p.x, p.y, radius + 1, [255, 150, 20]);
    cross(p.x, p.y, 2, [255, 220, 120]);
  }
  return { width, height, data: out };
}

