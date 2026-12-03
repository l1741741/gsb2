// Headless smoke test: renders the bundled sample through the same modules the
// browser demo uses, writes the wall preview and the two projector PNGs plus
// the calibration JSON, then re-composes from the exported pair. Exits non-zero
// if the recomposition disagrees with the preview.
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createPreviewEngine } from '../src/edgeblend/preview.js';
import { analyzeCoverage } from '../src/edgeblend/coverage.js';
import { buildExportBundle, recomposeFromExports, renderExportRecomposition } from '../src/edgeblend/export.js';
import { SAMPLE_RIG, sampleWallBounds, generateSampleMural } from '../src/edgeblend/sample.js';
import { encodePng } from '../src/edgeblend/png.js';

const outDir = process.argv[2] ?? 'artifacts';
const rig = {
  wall: { units: 'mm', width: null, height: null },
  projectors: SAMPLE_RIG.projectors.map((p) => ({
    name: p.name,
    resolution: { ...p.resolution },
    quad: p.quad.map((c) => ({ ...c })),
  })),
};
const source = generateSampleMural();
const bounds = sampleWallBounds();
const preview = createPreviewEngine({ rig, artwork: SAMPLE_RIG.artwork, source, bounds }).render(1000, 520);

await mkdir(outDir, { recursive: true });
await writeFile(join(outDir, 'wall-preview.png'), await encodePng(preview.width, preview.height, preview.pixels));

const bundle = await buildExportBundle({ rig, artwork: SAMPLE_RIG.artwork, source, generatedAt: new Date(0).toISOString() });
for (const file of bundle.files) {
  await writeFile(join(outDir, file.name), file.bytes);
  await writeFile(join(outDir, file.maskName), await encodePng(file.mask.width, file.mask.height, file.mask.data));
}
await writeFile(join(outDir, bundle.calibrationFile), `${JSON.stringify(bundle.calibration, null, 2)}\n`);

const recomposition = renderExportRecomposition({ outputs: bundle.outputs, rig, bounds, width: preview.width, height: preview.height });
await writeFile(join(outDir, 'recomposition-from-exports.png'), await encodePng(recomposition.width, recomposition.height, recomposition.pixels));

const verify = recomposeFromExports({ outputs: bundle.outputs, rig, bounds, preview });
const coverage = analyzeCoverage(rig);
const summary = {
  preview: { width: preview.width, height: preview.height },
  coverage: {
    coveredMm2: Math.round(coverage.coveredArea),
    overlapMm2: Math.round(coverage.overlapArea),
    gaps: coverage.gaps.length,
  },
  verify,
  pass: verify.consistent,
};
await writeFile(join(outDir, 'verify.json'), `${JSON.stringify(summary, null, 2)}\n`);
console.log(JSON.stringify(summary, null, 2));
process.exitCode = verify.consistent ? 0 : 1;
