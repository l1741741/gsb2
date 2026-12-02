// Writes the three generated datasets as offline files the demo can fetch
// without any upload step, and that reviewers can also feed back through the
// raw-file loader path.
//
// Output per dataset (under heightfield/demo/data/<name>/):
//   <name>.raw         packed uint16 little-endian height samples
//   <name>.json        sidecar header with physical dimensions
//   <name>-preview.png 8-bit grayscale preview (no-data rendered mid-gray)
//
// Run: npm run generate-data

import { mkdir, writeFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DATASET_GENERATORS } from '../src/datasets.js';
import { exportHeightFieldPreviewPng, exportHeightFieldRaw } from '../src/loader.js';

const here = dirname(fileURLToPath(import.meta.url));
const outputRoot = join(here, '..', 'demo', 'data');

async function main() {
  for (const [name, generate] of Object.entries(DATASET_GENERATORS)) {
    const field = generate();
    const directory = join(outputRoot, name);
    await mkdir(directory, { recursive: true });
    const { bytes, header } = exportHeightFieldRaw(field);
    const sidecar = { ...header, source: field.source, metadata: field.metadata };
    const preview = await exportHeightFieldPreviewPng(field);
    await writeFile(join(directory, `${name}.raw`), bytes);
    await writeFile(join(directory, `${name}.json`), `${JSON.stringify(sidecar, null, 2)}\n`);
    await writeFile(join(directory, `${name}-preview.png`), preview);
    const stats = field.stats();
    console.log(
      `[${name}] ${field.width}x${field.height} `
      + `valid=${stats.valid} missing=${stats.missing} `
      + `min=${stats.min.toFixed(3)} max=${stats.max.toFixed(3)} negatives=${stats.negatives}`,
    );
  }
  console.log(`datasets written to ${outputRoot}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
