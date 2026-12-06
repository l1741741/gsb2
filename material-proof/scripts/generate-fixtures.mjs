#!/usr/bin/env node
// Regenerate the committed proof fixtures under demo/fixtures/.
//
//   testchart_normal.png / testchart_roughness.png
//       33x17 odd-width chart: flat half, interleaved x-slope half and a
//       single edge column whose y tilt changes every row.
//   flat_normal.png / flat_roughness.png
//       33x17 entirely flat surface at the same dimensions.
//   interleaved_normal.png / interleaved_roughness.png
//       33x17 dense interleaved slopes across the whole image.
//
// The flat and interleaved pairs share dimensions so their distant highlights
// can be compared pixel for pixel.

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeNormalPng, encodeRoughnessPng } from '../src/encode.js';
import {
  createFlatSurface,
  createInterleavedSurface,
  createTestChart,
} from '../src/pattern.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixtureDir = join(here, '..', 'demo', 'fixtures');
mkdirSync(fixtureDir, { recursive: true });

const WIDTH = 33;
const HEIGHT = 17;

function writePair(name, surface) {
  writeFileSync(join(fixtureDir, `${name}_normal.png`), Buffer.from(encodeNormalPng(surface)));
  writeFileSync(join(fixtureDir, `${name}_roughness.png`), Buffer.from(encodeRoughnessPng(surface)));
  console.log(`wrote ${name} pair (${surface.width}x${surface.height})`);
}

writePair('testchart', createTestChart(WIDTH, HEIGHT));
writePair('flat', createFlatSurface(WIDTH, HEIGHT));
writePair('interleaved', createInterleavedSurface(WIDTH, HEIGHT));

const manifest = {
  format: 'material-proof-fixtures-v1',
  width: WIDTH,
  height: HEIGHT,
  files: {
    testchart: ['testchart_normal.png', 'testchart_roughness.png'],
    flat: ['flat_normal.png', 'flat_roughness.png'],
    interleaved: ['interleaved_normal.png', 'interleaved_roughness.png'],
  },
  normalConvention: 'RGB = local-space x,y,z; byte = round(255*(0.5+0.5*n))',
  roughnessConvention: 'grayscale byte = round(255*r)',
};
writeFileSync(join(fixtureDir, 'fixtures.json'), `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`fixtures directory: ${fixtureDir}`);
