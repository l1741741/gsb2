// End-to-end shrink pipeline: PNG in, PNGs + JSON report out.
//
// The source is never written: the decoded pixel hash is recorded before and
// after processing, and the report includes it. Outputs use the requested
// target pixel size exactly; the alignment block states the source crop origin
// and the per-axis scale so an atlas packer can place the result without
// guessing.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodePng, encodePng } from './png.js';
import { parseRegions, buildRegionMask, summarizeRegions } from './regions.js';
import { shrinkCrop, resolveShrinkOptions } from './shrink.js';
import { maskFromAlpha, labelComponents, detectBreaks, resolveConnectivityOptions } from './connectivity.js';
import { hashPixels, hashBytes } from './hash.js';
import { writePreview, writeDiff, writeBreakOverlay } from './preview.js';

export const TOOL_VERSION = '1.0.0';

export function validDimension(value) {
  return Number.isInteger(value) && value > 0;
}

// Optional trim of a fully-transparent border. Returns the crop in source
// pixels; the leading/trailing transparent rows are recorded so the caller can
// re-place the result at the original position.
export function transparentBounds(image, alphaThreshold = 0) {
  const { width, height, data } = image;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (data[(y * width + x) * 4 + 3] > alphaThreshold) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) return null;
  return { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
}

export function cropImage(image, crop) {
  const { width, height, data } = image;
  const out = new Uint8Array(crop.width * crop.height * 4);
  for (let y = 0; y < crop.height; y += 1) {
    const sourceRow = (crop.y + y) * width;
    const targetRow = y * crop.width;
    out.set(data.subarray((sourceRow + crop.x) * 4, (sourceRow + crop.x + crop.width) * 4),
      targetRow * 4);
  }
  return { width: crop.width, height: crop.height, data: out };
}

function buildMasks(regions, crop) {
  return {
    protect: buildRegionMask(regions, 'protect', crop, crop.width, crop.height),
    ignore: buildRegionMask(regions, 'ignore', crop, crop.width, crop.height),
  };
}

function coverageSummary(image) {
  let opaquePixels = 0;
  let partialPixels = 0;
  let transparentPixels = 0;
  let totalAlpha = 0;
  let dirtyTransparent = 0;
  const pixelCount = image.width * image.height;
  for (let i = 0; i < pixelCount; i += 1) {
    const alpha = image.data[i * 4 + 3];
    totalAlpha += alpha;
    if (alpha === 0) {
      transparentPixels += 1;
      if (image.data[i * 4] !== 0 || image.data[i * 4 + 1] !== 0 || image.data[i * 4 + 2] !== 0) {
        dirtyTransparent += 1;
      }
    } else if (alpha === 255) {
      opaquePixels += 1;
    } else {
      partialPixels += 1;
    }
  }
  return {
    width: image.width,
    height: image.height,
    pixels: pixelCount,
    opaquePixels,
    partialPixels,
    transparentPixels,
    dirtyTransparentPixels: dirtyTransparent,
    meanAlpha: totalAlpha / (pixelCount * 255),
  };
}

function breaksFor(image, sourceImage, crop, ignoredMask, options) {
  const sourceMask = maskFromAlpha(sourceImage.data, options.alphaThreshold);
  const sourceLabels = labelComponents(sourceMask, crop.width, crop.height, options.connectivity);
  const outputMask = maskFromAlpha(image.data, options.alphaThreshold);
  const outputLabels = labelComponents(outputMask, image.width, image.height, options.connectivity);
  const detection = detectBreaks({
    sourceLabels: sourceLabels.labels,
    sourceComponents: sourceLabels.components,
    outputLabels: outputLabels.labels,
    outputComponents: outputLabels.components,
    sourceWidth: crop.width,
    sourceHeight: crop.height,
    outputWidth: image.width,
    outputHeight: image.height,
    ignoredMask,
  }, options);
  return {
    ...detection,
    sourceComponentCount: sourceLabels.components.length,
    outputComponentCount: outputLabels.components.length,
  };
}

// Absolute coordinates for every break, so report readers can jump straight to
// the source and to the atlas cell.
function mapBreaks(breaks, crop, scaleX, scaleY) {
  return breaks.map((entry) => ({
    sourceComponent: {
      bounds: {
        x: crop.x + entry.sourceBounds.x,
        y: crop.y + entry.sourceBounds.y,
        width: entry.sourceBounds.width,
        height: entry.sourceBounds.height,
      },
      pixels: entry.sourcePixels,
      centroid: {
        x: crop.x + entry.sourceCentroid.x * scaleX,
        y: crop.y + entry.sourceCentroid.y * scaleY,
      },
    },
    outputFragments: entry.fragments.map((fragment) => ({
      bounds: { ...fragment.outputBounds },
      pixels: fragment.outputPixels,
      sourceShare: fragment.sourceShare,
      centroid: { ...fragment.outputCentroid },
    })),
  }));
}

/**
 * Runs the shrink and writes its artifacts.
 */
export function runShrink({
  inputPath,
  inputBytes,
  sourceImage,
  target,
  outputDir,
  regionsConfig = null,
  shrinkOptions = {},
  connectivityOptions = {},
  trim = false,
  zoom = 8,
  samples = null,
}) {
  const started = Date.now();
  const image = sourceImage ?? decodePng(inputBytes ?? readFileSync(inputPath));
  const sourceHashBefore = hashPixels(image);
  const fileHash = inputBytes ? hashBytes(inputBytes) : (inputPath ? hashBytes(readFileSync(inputPath)) : null);
  if (!validDimension(target?.width) || !validDimension(target?.height)) {
    throw new RangeError('target width and height must be positive integers');
  }

  const regions = parseRegions(regionsConfig);
  const bounds = transparentBounds(image);
  if (!bounds) throw new RangeError('source image is fully transparent; nothing to shrink');
  let crop;
  if (trim) {
    crop = { ...bounds };
  } else {
    crop = { x: 0, y: 0, width: image.width, height: image.height };
  }
  const cropImageValue = cropImage(image, crop);
  const regionMasks = buildMasks(regions, crop);

  const config = resolveShrinkOptions(shrinkOptions);
  const connectivity = resolveConnectivityOptions(connectivityOptions);

  const lineResult = shrinkCrop(cropImageValue, target.width, target.height, regionMasks, config);
  const plainResult = {
    width: lineResult.width,
    height: lineResult.height,
    data: lineResult.plain,
  };

  const scaleX = target.width / crop.width;
  const scaleY = target.height / crop.height;

  const ignored = regionMasks.ignore;
  const plainBreaks = breaksFor(plainResult, cropImageValue, crop, ignored, connectivity);
  const lineBreaks = breaksFor(lineResult, cropImageValue, crop, ignored, connectivity);

  const plainSummary = coverageSummary(plainResult);
  const lineSummary = coverageSummary(lineResult);

  // Protect / ignore accounting in output space.
  let protectedPixels = 0;
  let ignoredPixels = 0;
  if (lineResult.protectMask) {
    for (let i = 0; i < lineResult.protectMask.length; i += 1) protectedPixels += lineResult.protectMask[i];
  }
  if (lineResult.ignoreMask) {
    for (let i = 0; i < lineResult.ignoreMask.length; i += 1) ignoredPixels += lineResult.ignoreMask[i];
  }

  // A shadow sanity check: how much the line pass lifted pixels whose plain
  // alpha is faint (< 1/3) but whose source peak still reached the ink
  // threshold. A handful of such pixels at stroke edges is normal; a large
  // share means the pass is hardening a gradient.
  const faintLiftedPixels = lineResult.stats.faintLiftedPixels;
  const faintLiftedCoverage = lineResult.stats.faintLiftedCoverage;

  const outputPaths = {
    linePreserving: join(outputDir, 'line-preserving.png'),
    plain: join(outputDir, 'plain.png'),
    source: join(outputDir, 'input.png'),
    preview: join(outputDir, 'preview.png'),
    diff: join(outputDir, 'diff.png'),
    breaks: join(outputDir, 'breaks.png'),
    report: join(outputDir, 'report.json'),
  };
  mkdirSync(outputDir, { recursive: true });
  writeFileSync(outputPaths.linePreserving, encodePng(lineResult));
  writeFileSync(outputPaths.plain, encodePng(plainResult));
  // Always write a copy of the decoded source into the artifact folder for the
  // viewer, but never touch the user's file. The copy is re-encoded, so its
  // bytes can differ from the original; the report records the original's
  // file hash so the two can be compared.
  writeFileSync(outputPaths.source, encodePng(image));

  const cropMeta = {
    x: crop.x,
    y: crop.y,
    width: crop.width,
    height: crop.height,
    trimmed: Boolean(trim),
    trimmedBounds: bounds,
  };

  const alignment = {
    coordinateSpace: 'source-pixels',
    sourceSize: { width: image.width, height: image.height },
    crop: cropMeta,
    targetSize: { width: target.width, height: target.height },
    scale: { x: scaleX, y: scaleY },
    // Forward map: output pixel centre -> source pixel coordinates.
    outputToSource: {
      x: (ox) => crop.x + (ox + 0.5) / scaleX - 0.5,
      y: (oy) => crop.y + (oy + 0.5) / scaleY - 0.5,
      formula: 'source = crop.origin + (output_index + 0.5) / scale - 0.5',
    },
    // Atlas placement: where the trimmed result sits in the original canvas.
    placement: {
      offsetX: crop.x,
      offsetY: crop.y,
      widthInSource: crop.width,
      heightInSource: crop.height,
    },
    note: 'Output pixels are drawn at actual size; preview zoom is display-only and never changes the PNG.',
  };

  const breakList = mapBreaks(lineBreaks.breaks, crop, scaleX, scaleY);
  const plainBreakList = mapBreaks(plainBreaks.breaks, crop, scaleX, scaleY);

  const warnings = [];
  if (lineSummary.dirtyTransparentPixels > 0) {
    warnings.push('line-preserving output has colour under fully transparent pixels');
  }
  if (plainSummary.dirtyTransparentPixels > 0) {
    warnings.push('plain output has colour under fully transparent pixels');
  }
  if (faintLiftedPixels > 12 && faintLiftedCoverage / faintLiftedPixels > 0.35) {
    warnings.push('line pass strongly lifted faint pixels; check the diff for hardened shadows');
  }
  // Findings describe the artwork, not a defect in the tool: they explain what
  // the comparison found and do not change the verdict.
  const findings = [];
  const repairedBreaks = plainBreaks.breaks.length - lineBreaks.breaks.length;
  if (repairedBreaks > 0) {
    findings.push(`plain shrink broke ${repairedBreaks} line${repairedBreaks === 1 ? '' : 's'} that the line-preserving result kept joined`);
  }
  if (lineBreaks.breaks.length > 0) {
    findings.push(`line-preserving output still has ${lineBreaks.breaks.length} broken line(s); consider a protect region`);
  }

  const report = {
    tool: { name: 'lineart-shrink', version: TOOL_VERSION },
    generatedAt: new Date(started).toISOString(),
    input: {
      path: inputPath ?? null,
      sample: samples ?? null,
      width: image.width,
      height: image.height,
      fileHash,
      pixelHashBefore: sourceHashBefore,
    },
    outputPaths,
    alignment,
    options: {
      shrink: config,
      connectivity,
      zoom,
    },
    regions: {
      coordinateSpace: 'source-pixels',
      entries: summarizeRegions(regions),
      outputPixelsProtected: protectedPixels,
      outputPixelsIgnored: ignoredPixels,
    },
    results: {
      plain: {
        ...plainSummary,
        file: outputPaths.plain,
        breaks: plainBreakList,
      },
      linePreserving: {
        ...lineSummary,
        file: outputPaths.linePreserving,
        liftedPixels: lineResult.stats.liftedPixels,
        liftedCoverage: Number(lineResult.stats.liftedCoverage.toFixed(4)),
        faintLiftedPixels,
        faintLiftedMeanAlpha: faintLiftedPixels ? Number((faintLiftedCoverage / faintLiftedPixels).toFixed(4)) : 0,
        breaks: breakList,
      },
      // The line pass only ever raises alpha, so the set of output pixels above
      // the connectivity threshold is a superset of the plain result's. Two
      // fragments of one source component therefore cannot be pulled apart
      // *more* by the line pass than by the plain filter; both are reported.
      // `breaksIntroducedByLinePass` is the decisive check: it must stay empty.
      breaksIntroducedByLinePass: whatBiasedBreaks(lineBreaks, plainBreaks),
    },
    checks: {
      sourceUntouched: null, // filled after re-reading the file below
      transparentPixelsClean: plainSummary.dirtyTransparentPixels === 0 && lineSummary.dirtyTransparentPixels === 0,
      faintLiftRestrained: faintLiftedPixels <= 12 || faintLiftedCoverage / faintLiftedPixels <= 0.35,
      widenOnly: null, // filled after the line data exists
      noBreaksIntroduced: null,
      sourceOnlyBreaks: null,
    },
    findings,
    warnings,
  };

  const preview = writePreview({
    source: image,
    output: lineResult,
    plain: plainResult,
    crop: cropMeta,
    scaling: { scaleX, scaleY },
    breaks: lineBreaks.breaks,
    zoom,
    regions,
  });
  writeFileSync(outputPaths.preview, encodePng(preview));

  const diff = writeDiff({
    plain: plainResult,
    output: lineResult,
    target,
    zoom,
  });
  writeFileSync(outputPaths.diff, encodePng(diff));

  // Breaks the plain shrink had but the line pass repaired: their fragments get
  // amber boxes in the overlay. Both lists are already mapped to absolute
  // source coordinates, so the key comparison is direct.
  const lineBreakKeys = new Set(breakList.map((entry) => mapBreakKey(entry)));
  const repairedInOverlay = plainBreakList.filter((entry) => !lineBreakKeys.has(mapBreakKey(entry)));
  const breakOverlay = writeBreakOverlay({
    output: lineResult,
    breaks: lineBreaks.breaks,
    repairedBreaks: repairedInOverlay,
    crop: cropMeta,
    target,
    zoom,
  });
  writeFileSync(outputPaths.breaks, encodePng(breakOverlay));
  if (inputPath) {
    const after = decodePng(readFileSync(inputPath));
    report.checks.sourceUntouched = hashPixels(after) === sourceHashBefore;
    if (!report.checks.sourceUntouched) warnings.push('source file changed during the run');
  } else {
    report.checks.sourceUntouched = true;
  }
  report.checks.transparentPixelsClean = plainSummary.dirtyTransparentPixels === 0
    && lineSummary.dirtyTransparentPixels === 0;
  report.checks.faintLiftRestrained = faintLiftedPixels <= 12
    || faintLiftedCoverage / faintLiftedPixels <= 0.35;
  report.checks.widenOnly = checkWidenOnly(lineResult);
  report.checks.noBreaksIntroduced = report.results.breaksIntroducedByLinePass.length === 0;
  report.checks.sourceOnlyBreaks = lineBreaks.breaks.every((entry) => entry.sourcePixels > 0);
  report.verdict = warnings.length === 0 ? 'pass' : 'warn';
  writeFileSync(outputPaths.report, `${JSON.stringify(report, null, 2)}\n`);

  return { report, lineResult, plainResult, outputs: outputPaths, preview, diff };
}

// True when every output pixel's alpha in the line result is at or above the
// plain result's. This is the invariant that makes "line preserving never adds
// breaks" true by construction, so it is checked on the actual bytes.
function checkWidenOnly(lineResult) {
  for (let i = 0; i < lineResult.plain.length; i += 4) {
    if (lineResult.data[i + 3] < lineResult.plain[i + 3]) return false;
  }
  return true;
}

// Breaks that exist only in the line-preserving result and not in the plain
// result. The line pass only widens coverage, so this list must be empty; if it
// is not, either the resampler or the break mapper has a bug. Strokes that were
// already separate in the source are not reported by detectBreaks at all, so
// they cannot surface here.
function whatBiasedBreaks(lineBreaks, plainBreaks) {
  const plainKeys = new Set(plainBreaks.breaks.map((entry) => breakKey(entry)));
  return lineBreaks.breaks.filter((entry) => !plainKeys.has(breakKey(entry)));
}

function breakKey(entry) {
  return `${entry.sourceBounds.x},${entry.sourceBounds.y},${entry.sourceBounds.width},${entry.sourceBounds.height}`;
}

// Key for a mapped break entry (absolute source coordinates).
function mapBreakKey(entry) {
  const { x, y, width, height } = entry.sourceComponent.bounds;
  return `${x},${y},${width},${height}`;
}
