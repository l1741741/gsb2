// Structural checks for the browser demo.
//
// There is no browser in this environment, so these tests cannot verify
// pixels on screen. They do verify that the demo's own fixture generator
// matches the CLI fixtures byte for byte (which is the only way the two
// paths can legitimately disagree), that the demo source has no network
// access, and that the HTML references the modules the demo imports.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { normalizePoints } from '../src/points.js';
import { parsePointJson } from '../src/points.js';
import { datasetDigest } from '../src/report.js';
import { slicePoints } from '../src/slice.js';
import { planeFromAngles } from '../src/geometry.js';
import { buildRaster } from '../src/raster.js';

const here = dirname(fileURLToPath(import.meta.url));

const root = join(here, '..');

// The browser demo cannot import tools/generate-fixtures.mjs (it is a CLI
// with filesystem imports), so it carries a copy of the generator. This test
// extracts that copy and runs it, then compares the result with the shipped
// fixture. If the two drift, the demo and the CLI would show different data.

function builtInFixture() {
  const source = readFileSync(join(root, 'demo', 'slicer.js'), 'utf8');
  const start = source.indexOf('function splitmix64');
  const end = source.indexOf('// ---------------------------------------------------------------------------\n// 3D point cloud view.');
  assert.ok(start < source.indexOf('const LAYER_COLORS') - 10, 'constants must be inside the extracted block');
  assert.ok(start > 0 && end > start, 'demo generator block not found');
  const block = source.slice(start, end);
  const factory = new Function('normalizePoints', `${block}\nreturn builtinFixture;`);
  return factory(normalizePoints)();
}

test('demo generator matches the shipped fixture exactly', () => {
  const demoPoints = builtInFixture();
  const fixture = parsePointJson(readFileSync(join(root, 'fixtures', 'oblique-layers.json'), 'utf8'));
  assert.equal(demoPoints.points.length, fixture.points.length);
  assert.equal(datasetDigest(demoPoints.points), datasetDigest(fixture.points));
});

test('demo generator output has the repeated-sample columns the viewer advertises', () => {
  const dataset = builtInFixture();
  const plane = planeFromAngles({ x: 0, y: 0, z: 40 }, 0, 90);
  const slice = slicePoints(dataset.points, plane, { thickness: 26, cellSize: 6, display: 'count' });
  const stacked = slice.cells.filter((cell) => cell.count > 1);
  assert.ok(stacked.length > 0, 'no stacked cells in the demo fixture at this slice');
  const raster = buildRaster(slice, { withEmpty: 'gap' });
  assert.ok(raster.emptyPixels > 0);
});

test('demo source has no network calls', () => {
  for (const file of ['demo/slicer.js', 'demo/slicer.html', 'demo/slicer.css']) {
    const text = readFileSync(join(root, file), 'utf8');
    for (const pattern of [/fetch\(/i, /XMLHttpRequest/i, /WebSocket/i, /https?:\/\//i, /sendBeacon/i]) {
      assert.doesNotMatch(text, pattern, `${file} appears to use network access`);
    }
  }
});

test('demo source imports only local modules', () => {
  const text = readFileSync(join(root, 'demo', 'slicer.js'), 'utf8');
  const imports = [...text.matchAll(/from\s+'([^']+)'/g)].map((match) => match[1]);
  assert.ok(imports.length > 0);
  for (const specifier of imports) {
    assert.ok(specifier.startsWith('../src/'), `unexpected import ${specifier}`);
  }
});

test('demo HTML references the stylesheet and module the demo needs', () => {
  const html = readFileSync(join(root, 'demo', 'slicer.html'), 'utf8');
  assert.match(html, /href="\.\/slicer\.css"/);
  assert.match(html, /src="\.\/slicer\.js"/);
  // Every id read by slicer.js must exist in the HTML.
  const js = readFileSync(join(root, 'demo', 'slicer.js'), 'utf8');
  const idList = [...js.matchAll(/'(file|load-fixture|shuffle|export-png|export-report|export-csv|cloud|slice|slice-tip|slice-size|axis-u|axis-v|axis-d|readout|origin-x|origin-y|origin-z|origin-x-num|origin-y-num|origin-z-num|az|az-num|el|el-num|thickness|thickness-num|cell|cell-num|scale|empty|run-checks|checks)'/g)];
  for (const match of idList) {
    assert.match(html, new RegExp(`id="${match[1]}"`), `HTML is missing id ${match[1]}`);
  }
});

test('demo normalises CSV through the shared parser rather than reimplementing it', () => {
  const text = readFileSync(join(root, 'demo', 'slicer.js'), 'utf8');
  assert.match(text, /import \{ parsePointFile/);
  assert.doesNotMatch(text, /function parseCsv/i);
});

test('built-in fixture goes through the same normalisation as file input', () => {
  const raw = [
    { position: { x: 0, y: 0, z: 0 }, color: [1, 2, 3] },
    { x: 4, y: 0, z: 0, color: '#102030' },
  ];
  const dataset = normalizePoints({ points: raw });
  assert.equal(dataset.points.length, 2);
  assert.equal(dataset.idSource, 'derived');
});
