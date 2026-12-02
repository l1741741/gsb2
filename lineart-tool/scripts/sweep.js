// Development sweep: run the shrink pipeline across every sample and a set of
// target sizes, print a one-line summary per run. Also used by the manual
// evidence step; tests do not depend on it.
//
//   node scripts/sweep.js

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runShrink } from '../src/pipeline.js';
import { writeGallery } from '../bin/make-gallery.js';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const manifest = JSON.parse(readFileSync(join(ROOT, 'samples', 'manifest.json'), 'utf8'));

const SIZES = {
  diagonal: [[113, 75], [97, 64], [226, 150]],
  crossing: [[90, 60], [108, 72], [180, 120]],
  soft: [[100, 65], [120, 78], [200, 130]],
  edge: [[51, 38], [61, 45], [102, 76], [79, 59]],
};

let failures = 0;
for (const sample of manifest.samples) {
  for (const [width, height] of SIZES[sample.id]) {
    const outDir = join(ROOT, 'out', `${sample.id}-${width}x${height}`);
    const { report } = runShrink({
      input: join(ROOT, "samples", `${sample.id}.png`),
      width,
      height,
      outDir,
      name: sample.id,
      mask: { protect: [], ignore: [] },
      write: true,
    });
    const r = report;
    const line = [
      `${sample.id} ${width}x${height}`,
      r.verdict.ok ? 'PASS' : 'REVIEW',
      `breaks ${r.average.qa.summary.breakCount}->${r.protected.qa.summary.breakCount}`,
      `lost ${r.average.qa.summary.lostCount}->${r.protected.qa.summary.lostCount}`,
      `merges ${r.average.qa.summary.mergeCount}->${r.protected.qa.summary.mergeCount}`,
      `retain ${r.comparison.retention.average.meanAlpha.toFixed(2)}->${r.comparison.retention.protected.meanAlpha.toFixed(2)}`,
      `soft ${r.comparison.softIntegrity.changedPixels}/${r.comparison.softIntegrity.samples}`,
      `locality ${r.comparison.protectionLocality.locality.toFixed(3)}`,
      `underRGB ${r.comparison.hiddenUndercolourOutput.transparentPixelsWithRgb}`,
    ].join('  ');
    console.log(line);
    if (!r.verdict.ok) {
      failures += 1;
      for (const check of r.verdict.checks) {
        if (!check.ok) console.log(`    FAIL ${check.id}: ${check.detail}`);
      }
    }
  }
}

const reportDirs = Object.keys(SIZES).flatMap((id) => SIZES[id].map(([w, h]) => join(ROOT, 'out', `${id}-${w}x${h}`)));
const gallery = writeGallery({ dirs: reportDirs, outPath: join(ROOT, 'out', 'index.html') });
console.log(`\n${failures} failing run(s); ${reportDirs.length} output dirs; gallery ${gallery.outPath} (${gallery.count} reports)`);
