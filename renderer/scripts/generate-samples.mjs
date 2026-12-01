#!/usr/bin/env node
// Generate the three self-built 16-bit height-map datasets as PNG fixtures
// under samples/, plus samples/params.json with the recommended viewing/light
// parameters used by the workbench sample buttons and verification.

import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { DATASET_SPECS } from '../src/hf/generate.js';
import { encodeGray16PNG } from '../src/hf/png.js';

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, '..', 'samples');
await mkdir(outDir, { recursive: true });

const manifest = {
  note: 'Self-generated deterministic 16-bit grayscale height maps. raw 32768 = reference plane z=0 under zeroNorm 0.5 / spanMm 8; 65535 = no-data.',
  datasets: [],
};

for (const spec of DATASET_SPECS) {
  const field = spec.generate();
  const png = await encodeGray16PNG(field.nx, field.ny, field.raw);
  const fileName = `${spec.id}.png`;
  await writeFile(join(outDir, fileName), png);
  manifest.datasets.push({
    id: spec.id,
    label: spec.label,
    description: spec.description,
    file: fileName,
    widthPx: field.nx,
    heightPx: field.ny,
    nodataRaw: field.nodataRaw,
    recommended: spec.recommended,
  });
  console.log(`wrote samples/${fileName}  ${field.nx}x${field.ny}  ${png.length} bytes`);
}

await writeFile(join(outDir, 'params.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log('wrote samples/params.json');
