// Thin wrapper so the CLI and the generated samples directory stay in sync:
// `node tools/lineart/generate-samples.js [outDir]` writes one folder per
// built-in sample using its declared target size.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { SAMPLES, buildSample } from './samples.js';
import { runShrink } from './pipeline.js';

const outputRoot = resolve(process.argv[2] ?? join(import.meta.dirname, '..', '..', 'samples', 'lineart'));
mkdirSync(outputRoot, { recursive: true });

const summary = [];
for (const spec of SAMPLES) {
  const sample = buildSample(spec.id);
  const outputDir = join(outputRoot, spec.id);
  mkdirSync(outputDir, { recursive: true });
  const result = runShrink({
    sourceImage: sample.image,
    target: spec.target,
    outputDir,
    zoom: 8,
    samples: spec.id,
  });
  summary.push({
    id: spec.id,
    source: `${sample.width}x${sample.height}`,
    target: `${spec.target.width}x${spec.target.height}`,
    breaks: result.report.results.linePreserving.breaks.length,
    verdict: result.report.verdict,
  });
}
writeFileSync(join(outputRoot, 'index.json'), `${JSON.stringify({
  generated: SAMPLES.map((sample) => ({
    id: sample.id,
    title: sample.title,
    source: { width: sample.width, height: sample.height },
    target: sample.target,
  })),
  runs: summary,
}, null, 2)}\n`);
process.stdout.write(`${summary.map((row) => `${row.id.padEnd(20)} ${row.source} -> ${row.target}  breaks ${row.breaks}  ${row.verdict}`).join('\n')}\n`);
