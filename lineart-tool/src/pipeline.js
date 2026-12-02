// End-to-end pipeline: source PNG → ordinary + protected shrink → QA → files.
//
// The pipeline never writes to the source directory and never modifies the
// input buffer. All outputs go under a caller-provided output directory.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { decodePng, encodePng, normalizeTransparentRgb } from './png.js';
import { createAlignment } from './alignment.js';
import { coverage, protectionWeights, validateRegionMask, applyRegions, emptyRegionMask } from './mask.js';
import { resample, differenceImage } from './resample.js';
import { analyzeConnectivity, annotateReport } from './qa.js';
import {
  lineRetention,
  softIntegrity,
  hiddenUndercolour,
  alphaSummary,
  differenceSummary,
  protectionLocality,
} from './metrics.js';
import { renderPreviewHtml } from './preview.js';

export const DEFAULTS = Object.freeze({
  supportRadius: 2,
  edgeSlope: 0.18,
  relativeEdge: 0.28,
  minCoverage: 0.02,
  lineStrength: 1,
  visibilityFloor: 0.25,
  sourceThresholds: { strong: 0.5, weak: 0.06 },
  diffGain: 4,
  minComponentPixels: 2,
});

function parseSize(value, name) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive integer`);
  }
  return value;
}

/**
 * @param {object} options
 * @param {Buffer|Uint8Array|string} options.input PNG buffer or path
 * @param {number} options.width
 * @param {number} options.height
 * @param {string} options.outDir
 * @param {string} [options.name]
 * @param {object} [options.mask] region mask object (protect/ignore)
 * @param {object} [options.config] tuning overrides
 * @param {boolean} [options.write] write files (default true)
 */
export function runShrink(options) {
  const {
    input,
    width,
    height,
    outDir,
    name,
    mask = emptyRegionMask(),
    config = {},
    write = true,
  } = options;

  const settings = {
    ...DEFAULTS,
    ...config,
    sourceThresholds: { ...DEFAULTS.sourceThresholds, ...(config.sourceThresholds ?? {}) },
  };
  const outWidth = parseSize(width, 'width');
  const outHeight = parseSize(height, 'height');
  if (!outDir) throw new TypeError('outDir is required');

  const inputBuffer = typeof input === 'string' ? readFileSync(input) : Buffer.from(input);
  // Decode without normalising first so the report can state, truthfully, how
  // much hidden undercolour the *source* carried.
  const source = decodePng(inputBuffer, { normalize: false });
  const sourceUndercolour = hiddenUndercolour(source);
  normalizeTransparentRgb(source.data);
  if (outWidth > source.width || outHeight > source.height) {
    // Upscaling is supported but almost always a mistake for an atlas; warn.
    settings.warning = 'target is larger than the source; result is bilinearly upscaled';
  }
  const stem = name ?? (typeof input === 'string' ? basename(input, '.png') : 'lineart');
  const alignment = createAlignment(source.width, source.height, outWidth, outHeight);

  const cover = coverage(source.data, source.width, source.height);
  const auto = protectionWeights(cover, source.width, source.height, {
    supportRadius: settings.supportRadius,
    edgeSlope: settings.edgeSlope,
    relativeEdge: settings.relativeEdge,
    minCoverage: settings.minCoverage,
  });
  const regions = validateRegionMask(mask, source.width, source.height);
  const merged = applyRegions(auto.weights, source.width, source.height, regions);

  const average = resample(source, outWidth, outHeight, { mode: 'box' });
  const protectedImage = resample(source, outWidth, outHeight, {
    mode: 'line',
    weights: merged.weights,
    lineStrength: settings.lineStrength,
  });

  const qaAverage = analyzeConnectivity(source, average, alignment, {
    sourceThresholds: settings.sourceThresholds,
    visibilityFloor: settings.visibilityFloor,
    minComponentPixels: settings.minComponentPixels,
  });
  const qaProtected = analyzeConnectivity(source, protectedImage, alignment, {
    sourceThresholds: settings.sourceThresholds,
    visibilityFloor: settings.visibilityFloor,
    minComponentPixels: settings.minComponentPixels,
  });

  const diff = differenceImage(average, protectedImage, { gain: settings.diffGain });
  const retention = lineRetention(auto.core, source.width, source.height, {
    average,
    protected: protectedImage,
  }, alignment);
  const soft = softIntegrity(auto.soft, auto.distanceToCore, source.width, source.height, average, protectedImage, alignment, {
    supportRadius: settings.supportRadius,
  });
  const locality = protectionLocality(merged.weights, source.width, source.height, average, protectedImage, alignment);
  const averageUndercolour = hiddenUndercolour(average);
  const protectedUndercolour = hiddenUndercolour(protectedImage);
  const undercolour = {
    // Both results are checked; the verdict uses the union so a defect in
    // either output fails the run.
    output: {
      transparentPixelsWithRgb: averageUndercolour.transparentPixelsWithRgb
        + protectedUndercolour.transparentPixelsWithRgb,
      maxRgbComponent: Math.max(averageUndercolour.maxRgbComponent, protectedUndercolour.maxRgbComponent),
    },
    averageOnly: averageUndercolour,
    protectedOnly: protectedUndercolour,
    source: sourceUndercolour,
  };
  const diffStats = differenceSummary(average, protectedImage);
  const annotated = annotateReport(protectedImage, qaProtected, { radius: 4 });
  const annotatedAverage = annotateReport(average, qaAverage, { radius: 4 });

  const report = {
    tool: 'lineart-tool',
    version: 1,
    name: stem,
    source: {
      width: source.width,
      height: source.height,
      bytes: inputBuffer.length,
      hiddenUndercolour: undercolour.source,
    },
    target: { width: outWidth, height: outHeight },
    alignment: alignment.describe(),
    settings: {
      supportRadius: settings.supportRadius,
      edgeSlope: settings.edgeSlope,
      relativeEdge: settings.relativeEdge,
      minCoverage: settings.minCoverage,
      lineStrength: settings.lineStrength,
      visibilityFloor: settings.visibilityFloor,
      sourceThresholds: settings.sourceThresholds,
      diffGain: settings.diffGain,
      ...(settings.warning ? { warning: settings.warning } : {}),
    },
    mask: {
      protect: regions.protect,
      ignore: regions.ignore,
      dropped: regions.dropped,
      protectPixels: merged.protectPixels,
      ignorePixels: merged.ignorePixels,
    },
    lineCore: {
      corePixels: auto.core.reduce((sum, v) => sum + v, 0),
      softPixels: auto.soft.reduce((sum, v) => sum + v, 0),
      inkPixels: auto.ink.reduce((sum, v) => sum + v, 0),
      protectedSourcePixels: merged.weights.reduce((sum, w) => sum + (w > 0 ? 1 : 0), 0),
    },
    average: {
      mode: 'box',
      stats: average.stats,
      alpha: alphaSummary(average),
      qa: qaAverage,
    },
    protected: {
      mode: 'line',
      stats: protectedImage.stats,
      alpha: alphaSummary(protectedImage),
      qa: qaProtected,
    },
    comparison: {
      retention,
      softIntegrity: soft,
      protectionLocality: locality,
      difference: diffStats,
      hiddenUndercolourOutput: undercolour.output,
      hiddenUndercolourByResult: {
        average: undercolour.averageOnly,
        protected: undercolour.protectedOnly,
      },
    },
    verdict: buildVerdict({ qaAverage, qaProtected, soft, locality, undercolour: undercolour.output }),
    files: {},
  };

  if (write) {
    mkdirSync(outDir, { recursive: true });
    const writePng = (suffix, image) => {
      const path = resolve(join(outDir, `${stem}${suffix}.png`));
      writeFileSync(path, encodePng(image));
      return path;
    };
    report.files = {
      source: writePng('.source', source),
      average: writePng('.average', average),
      protected: writePng('.protected', protectedImage),
      difference: writePng('.diff', diff.image),
      annotatedAverage: writePng('.average.qa', annotatedAverage),
      annotated: writePng('.protected.qa', annotated),
    };
    const reportJson = join(outDir, `${stem}.report.json`);
    writeFileSync(reportJson, `${JSON.stringify(report, null, 2)}\n`);
    report.files.report = resolve(reportJson);

    const html = renderPreviewHtml({
      report,
      sources: {
        source: `${stem}.source.png`,
        average: `${stem}.average.png`,
        protected: `${stem}.protected.png`,
        difference: `${stem}.diff.png`,
        annotatedAverage: `${stem}.average.qa.png`,
        annotated: `${stem}.protected.qa.png`,
      },
      images: {
        source,
        average,
        protected: protectedImage,
        difference: diff.image,
        annotatedAverage,
        annotated,
      },
    });
    const htmlPath = join(outDir, `${stem}.preview.html`);
    writeFileSync(htmlPath, html);
    report.files.preview = resolve(htmlPath);

    const markdown = renderMarkdown(report);
    const mdPath = join(outDir, `${stem}.report.md`);
    writeFileSync(mdPath, markdown);
    report.files.markdown = resolve(mdPath);
  }

  return {
    report,
    images: {
      source,
      average,
      protected: protectedImage,
      difference: diff.image,
      annotatedAverage,
      annotated,
    },
  };
}

function buildVerdict({ qaAverage, qaProtected, soft, locality, undercolour }) {
  const checks = [];
  checks.push({
    id: 'no-hidden-undercolour',
    ok: undercolour.transparentPixelsWithRgb === 0,
    detail: `${undercolour.transparentPixelsWithRgb} transparent pixels with non-zero RGB`,
  });
  checks.push({
    id: 'protected-not-worse-for-connectivity',
    ok: qaProtected.summary.breakCount <= qaAverage.summary.breakCount
      && qaProtected.summary.lostCount <= qaAverage.summary.lostCount,
    detail: `average ${qaAverage.summary.breakCount} breaks / ${qaAverage.summary.lostCount} lost, `
      + `protected ${qaProtected.summary.breakCount} breaks / ${qaProtected.summary.lostCount} lost`,
  });
  checks.push({
    id: 'soft-areas-untouched',
    ok: soft.changedPixels === 0 || soft.changedFraction <= 0.02,
    detail: `${soft.changedPixels}/${soft.samples} distant soft pixels changed`,
  });
  checks.push({
    id: 'changes-confined-to-protection',
    ok: locality.locality >= 0.98,
    detail: `${(locality.locality * 100).toFixed(2)}% of changed pixels are inside the protected band`,
  });
  return {
    ok: checks.every((check) => check.ok),
    checks,
  };
}

export function renderMarkdown(report) {
  const lines = [];
  const r = report;
  lines.push(`# Line-art shrink report — ${r.name}`, '');
  lines.push(`Source ${r.source.width}×${r.source.height} → ${r.target.width}×${r.target.height} `
    + `(scale ${r.alignment.scale.x.toFixed(4)} × ${r.alignment.scale.y.toFixed(4)}).`, '');
  lines.push(`Verdict: **${r.verdict.ok ? 'PASS' : 'REVIEW'}**`, '');
  lines.push('## Checks', '');
  lines.push('| check | result | detail |', '| --- | --- | --- |');
  for (const check of r.verdict.checks) {
    lines.push(`| ${check.id} | ${check.ok ? 'ok' : 'review'} | ${check.detail} |`);
  }
  lines.push('');
  lines.push('## Connectivity QA', '');
  lines.push('| result | source comps | output comps | breaks | lost | merges |', '| --- | --- | --- | --- | --- | --- |');
  for (const [label, qa] of [['ordinary', r.average.qa], ['protected', r.protected.qa]]) {
    lines.push(`| ${label} | ${qa.summary.sourceComponents} | ${qa.summary.outputComponents} `
      + `| ${qa.summary.breakCount} | ${qa.summary.lostCount} | ${qa.summary.mergeCount} |`);
  }
  lines.push('');
  if (r.average.qa.breaks.length) {
    lines.push('Break locations in the ordinary result (source-space boxes):', '');
    for (const b of r.average.qa.breaks) {
      lines.push(`- source ${fmtBox(b.source)} · gap ${b.separationPixels} output px · ${b.outputComponents.length} pieces`);
    }
    lines.push('');
  }
  if (r.protected.qa.breaks.length) {
    lines.push('Break locations in the protected result:', '');
    for (const b of r.protected.qa.breaks) {
      lines.push(`- source ${fmtBox(b.source)} · gap ${b.separationPixels} output px`);
    }
    lines.push('');
  }
  lines.push('## Thin-line retention', '');
  const ret = r.comparison.retention;
  lines.push('| result | samples | mean alpha | p10 alpha | faint fraction (<0.2) |', '| --- | --- | --- | --- | --- |');
  for (const label of ['average', 'protected']) {
    const v = ret[label];
    lines.push(`| ${label} | ${v.samples} | ${v.meanAlpha.toFixed(3)} | ${v.p10Alpha.toFixed(3)} | ${(v.faintFraction * 100).toFixed(1)}% |`);
  }
  if (ret.lift) {
    lines.push('', `Lift: mean ${signed(ret.lift.meanAlpha)}, p10 ${signed(ret.lift.p10Alpha)}, `
      + `faint fraction ${signed(ret.lift.faintFraction * 100)} pp.`);
  }
  lines.push('');
  lines.push('## Soft-area integrity', '');
  lines.push(`- sampled distant soft pixels: ${r.comparison.softIntegrity.samples}`);
  lines.push(`- changed: ${r.comparison.softIntegrity.changedPixels} `
    + `(${(r.comparison.softIntegrity.changedFraction * 100).toFixed(2)}%)`);
  lines.push(`- max alpha delta: ${r.comparison.softIntegrity.maxAlphaDelta.toFixed(4)}`);
  lines.push(`- changes inside protection: ${(r.comparison.protectionLocality.locality * 100).toFixed(2)}%`);
  lines.push(`- transparent pixels with hidden RGB: output ${r.comparison.hiddenUndercolourOutput.transparentPixelsWithRgb}`
    + ` (source ${r.source.hiddenUndercolour.transparentPixelsWithRgb})`);
  lines.push('');
  lines.push('## Alignment', '');
  lines.push(`- forward: ${r.alignment.forward.x} ; ${r.alignment.forward.y}`);
  lines.push(`- inverse: ${r.alignment.inverse.x} ; ${r.alignment.inverse.y}`);
  lines.push('');
  lines.push('Landmarks:', '');
  lines.push('| landmark | source | output |', '| --- | --- | --- |');
  for (const lm of r.alignment.landmarks) {
    lines.push(`| ${lm.name} | ${fmtPoint(lm.source)} | ${fmtPoint(lm.output)} |`);
  }
  lines.push('');
  lines.push('## Files', '');
  for (const [key, path] of Object.entries(r.files)) lines.push(`- ${key}: ${path}`);
  lines.push('');
  return `${lines.join('\n')}\n`;
}

function fmtPoint(point) {
  if (!point) return '—';
  return `(${Number(point.x.toFixed(2))}, ${Number(point.y.toFixed(2))})`;
}

function fmtBox(box) {
  if (!box) return '—';
  return `x=${box.x} y=${box.y} w=${box.width} h=${box.height}`;
}

function signed(value) {
  return `${value >= 0 ? '+' : ''}${value.toFixed(3)}`;
}
