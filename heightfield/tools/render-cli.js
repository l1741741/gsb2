// Headless render CLI: produces the same single-view comparison bundle the
// browser demo exports, without opening a browser.
//
// Usage:
//   node tools/render-cli.js --dataset steps --out ./out [options]
//   node tools/render-cli.js --raw path.raw --header path.json --out ./out
//
// Options (all optional, defaults match the demo panel):
//   --cam-az 25 --cam-el 55 --ppm 3
//   --light-az 315 --light-el 18 --z 1 --ambient 0.25
//   --no-shadow

import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import { DATASET_GENERATORS } from '../src/datasets.js';
import { loadHeightFieldFromRaw } from '../src/loader.js';
import { createCamera, fitViewport } from '../src/camera.js';
import { renderHeightField } from '../src/render.js';
import { writeExportBundle } from '../src/exporter.js';

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      if (key === 'no-shadow') { args.shadow = false; continue; }
      args[key] = argv[i + 1];
      i += 1;
    }
  }
  return args;
}

async function resolveField(args) {
  if (args.raw) {
    if (!args.header) throw new Error('--raw requires --header path.json');
    const [bytes, headerText] = await Promise.all([
      readFile(resolve(args.raw)),
      readFile(resolve(args.header), 'utf8'),
    ]);
    return loadHeightFieldFromRaw(new Uint8Array(bytes), JSON.parse(headerText));
  }
  const name = args.dataset ?? 'steps';
  const generator = DATASET_GENERATORS[name];
  if (!generator) throw new Error(`unknown dataset ${name}; choose one of ${Object.keys(DATASET_GENERATORS).join(', ')}`);
  return generator();
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const field = await resolveField(args);
  const camera = createCamera({
    azimuthDegrees: Number(args['cam-az'] ?? 25),
    elevationDegrees: Number(args['cam-el'] ?? 55),
    pixelsPerMm: Number(args.ppm ?? 3),
  });
  const viewport = fitViewport(field, camera);
  const result = renderHeightField(field, camera, viewport, {
    zExaggeration: Number(args.z ?? 1),
    lightAzimuthDegrees: Number(args['light-az'] ?? 315),
    lightElevationDegrees: Number(args['light-el'] ?? 18),
    ambient: Number(args.ambient ?? 0.25),
    shadowEnabled: args.shadow !== false,
    shadowBiasMm: 0.03,
  });
  const outDir = resolve(args.out ?? join(dirname(fileURLToPath(import.meta.url)), '..', 'out'));
  await mkdir(outDir, { recursive: true });
  const base = args.name ?? args.dataset ?? 'heightfield';
  const written = await writeExportBundle(
    async (name, bytes) => writeFile(join(outDir, name), bytes),
    field,
    result,
    {
      baseName: base,
      sourceName: args.raw ? args.raw : `generated:${base}`,
      generatedAt: new Date().toISOString(),
      notes: `headless render-cli, viewport ${result.width}x${result.height}`,
    },
  );
  const shadowPixels = result.classification.reduce((sum, value) => sum + (value === 1 ? 1 : 0), 0);
  console.log(`rendered ${field.width}x${field.height} field -> ${outDir}`);
  console.log(`viewport ${result.width}x${result.height}, shadow pixels ${shadowPixels}`);
  for (const name of written) console.log(`  ${name}`);
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
