// Verifies pipeline output against the ground truth recorded in
// samples/manifest.json. This is the machine-checkable half of the manual
// review: it does not eyeball images, it asserts geometry.
//
//   node scripts/verify-manifest.js

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodePng } from '../src/png.js';
import { runShrink } from '../src/pipeline.js';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const manifest = JSON.parse(readFileSync(join(ROOT, 'samples', 'manifest.json'), 'utf8'));

const SIZES = {
  diagonal: [[113, 75], [97, 64]],
  crossing: [[90, 60]],
  soft: [[100, 65]],
  edge: [[51, 38], [61, 45], [79, 59], [102, 76]],
};

let failures = 0;
function check(condition, message) {
  if (condition) return;
  failures += 1;
  console.log(`FAIL ${message}`);
}

for (const sample of manifest.samples) {
  const source = decodePng(readFileSync(join(ROOT, 'samples', `${sample.id}.png`)), { normalize: false });
  if (sample.hiddenUndercolourRegion) {
    const { x, y, width, height } = sample.hiddenUndercolourRegion;
    let dirty = 0;
    for (let yy = y; yy < y + height; yy += 1) {
      for (let xx = x; xx < x + width; xx += 1) {
        const p = (yy * source.width + xx) * 4;
        if (source.data[p + 3] === 0 && (source.data[p] || source.data[p + 1] || source.data[p + 2])) dirty += 1;
      }
    }
    check(dirty > 0, `${sample.id}: expected hidden undercolour in the manifest region, found none`);
  }

  for (const [width, height] of SIZES[sample.id] ?? []) {
    const outDir = join(ROOT, 'out', 'verify', `${sample.id}-${width}x${height}`);
    const { report, images } = runShrink({
      input: join(ROOT, 'samples', `${sample.id}.png`),
      width,
      height,
      outDir,
      name: sample.id,
      write: true,
    });
    const label = `${sample.id} ${width}x${height}`;

    check(images.average.width === width && images.average.height === height, `${label}: average size`);
    check(images.protected.width === width && images.protected.height === height, `${label}: protected size`);
    check(report.alignment.output.width === width, `${label}: alignment output width`);
    check(report.alignment.scale.x === width / source.width, `${label}: scaleX exact`);
    check(report.alignment.scale.y === height / source.height, `${label}: scaleY exact`);
    check(report.comparison.hiddenUndercolourOutput.transparentPixelsWithRgb === 0,
      `${label}: output carries no hidden undercolour`);
    check(report.verdict.ok, `${label}: verdict is PASS`);
    check(report.comparison.protectionLocality.changedOutsideProtection === 0,
      `${label}: no changes outside protection`);
    check(report.protected.qa.summary.breakCount <= report.average.qa.summary.breakCount,
      `${label}: protection did not add breaks`);
    check(report.protected.qa.summary.lostCount <= report.average.qa.summary.lostCount,
      `${label}: protection did not lose strokes`);

    // Every intentional gap must not be reported as a break in either result.
    for (const gapSpec of sample.intentionallyDisconnected ?? []) {
      const [[x0, y0], [x1, y1]] = gapSpec.gap;
      const gap = {
        x: Math.min(x0, x1) - 2,
        y: Math.min(y0, y1) - 2,
        width: Math.abs(x1 - x0) + 4,
        height: Math.abs(y1 - y0) + 4,
      };
      for (const [name, qa] of [['ordinary', report.average.qa], ['protected', report.protected.qa]]) {
        const hits = qa.breaks.filter((b) => b.source
          && b.source.x < gap.x + gap.width && b.source.x + b.source.width > gap.x
          && b.source.y < gap.y + gap.height && b.source.y + b.source.height > gap.y);
        check(hits.length === 0, `${label}: ${name} falsely reported the intentional gap (${x0},${y0})`);
      }
    }

    // Edge-touching content must stay inside the target and reach its border.
    if (sample.id === 'edge') {
      const bounds = report.protected.alpha.contentBounds;
      check(bounds.x === 0, `${label}: content should touch the left border`);
      check(bounds.y === 0, `${label}: content should touch the top border`);
      check(bounds.x + bounds.width === width, `${label}: content should touch the right border`);
      check(bounds.y + bounds.height === height, `${label}: content should touch the bottom border`);
    }

    console.log(`ok   ${label} breaks ${report.average.qa.summary.breakCount}->${report.protected.qa.summary.breakCount}`
      + ` retain ${report.comparison.retention.average.meanAlpha.toFixed(2)}->${report.comparison.retention.protected.meanAlpha.toFixed(2)}`
      + ` soft ${report.comparison.softIntegrity.changedPixels}/${report.comparison.softIntegrity.samples}`);
  }
}

console.log(`\n${failures} failure(s)`);
process.exitCode = failures ? 1 : 0;
