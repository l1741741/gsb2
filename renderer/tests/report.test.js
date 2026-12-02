import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { parsePointJson, parsePointFile } from '../src/points.js';
import { planeFromAngles } from '../src/geometry.js';
import { buildReport, reportCsv, stableStringify, datasetDigest } from '../src/report.js';
import { encodePng } from '../src/exporters.js';
import { sha256 } from '../src/hash.js';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

function load(name) {
  return parsePointJson(readFileSync(join(root, 'fixtures', name), 'utf8'));
}

// Deterministic permutation, independent of the generator used for the
// shuffled fixture, so the report comparison is exercised twice.
function permute(points) {
  let seed = 1234567;
  const next = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  const copy = [...points];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(next() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

const PLANES = [
  { name: 'horizontal mid', plane: planeFromAngles({ x: 0, y: 0, z: 30 }, 0, 90), options: { thickness: 12, cellSize: 6 } },
  { name: 'horizontal wide', plane: planeFromAngles({ x: 0, y: 0, z: 90 }, 0, 90), options: { thickness: 40, cellSize: 8 } },
  { name: 'oblique', plane: planeFromAngles({ x: 10, y: 10, z: 40 }, 35, 55), options: { thickness: 9, cellSize: 5 } },
  { name: 'vertical', plane: planeFromAngles({ x: 0, y: 0, z: 0 }, 0, 0), options: { thickness: 6, cellSize: 4 } },
  { name: 'count mode', plane: planeFromAngles({ x: 0, y: 0, z: 45 }, 0, 90), options: { thickness: 18, cellSize: 5, display: 'count' } },
  { name: 'exclusive boundary', plane: planeFromAngles({ x: 0, y: 0, z: 40 }, 0, 90), options: { thickness: 10, cellSize: 5, boundary: 'exclusive' } },
  { name: 'marker empty', plane: planeFromAngles({ x: 0, y: 0, z: 20 }, 0, 90), options: { thickness: 6, cellSize: 5, withEmpty: 'marker' } },
];

test('report is byte-identical for the shipped fixture and its permutation', () => {
  const base = load('oblique-layers.json');
  const shuffled = load('oblique-layers-shuffled.json');
  for (const { name, plane, options } of PLANES) {
    const a = buildReport(base.points, plane, options, base);
    const b = buildReport(shuffled.points, plane, options, shuffled);
    const pngA = encodePng(a.raster.width, a.raster.height, a.raster.data);
    const pngB = encodePng(b.raster.width, b.raster.height, b.raster.data);
    assert.equal(stableStringify(a.report), stableStringify(b.report), `report differs: ${name}`);
    assert.equal(reportCsv(a.report), reportCsv(b.report), `csv differs: ${name}`);
    assert.equal(sha256(pngA), sha256(pngB), `png differs: ${name}`);
    assert.equal(a.report.dataset.contentDigest, b.report.dataset.contentDigest, `digest differs: ${name}`);
  }
});

test('report is byte-identical for an independently computed permutation', () => {
  const base = load('oblique-layers.json');
  const permuted = { ...base, points: permute(base.points) };
  const plane = PLANES[2].plane;
  const a = buildReport(base.points, plane, PLANES[2].options, base);
  const b = buildReport(permuted.points, plane, PLANES[2].options, permuted);
  assert.equal(stableStringify(a.report), stableStringify(b.report));
});

test('the report states the slice policy explicitly', () => {
  const base = load('oblique-layers.json');
  for (const { plane, options } of PLANES) {
    const { report } = buildReport(base.points, plane, options, base);
    assert.match(report.slice.distanceTest, /thickness\/2/);
    assert.equal(report.slice.boundaryMode, options.boundary ?? 'inclusive');
    assert.equal(report.slice.displayMode, options.display ?? 'nearest');
    assert.equal(report.slice.emptyCellMode, options.withEmpty ?? 'gap');
    assert.equal(report.plane.basis.handedness, 'u x v = n');
    assert.ok(['world Z', 'world Y'].includes(report.plane.basis.referenceAxis));
    assert.ok(report.provenance.csvColumns.length > 0);
  }
});

test('the report records policy but not the input order itself', () => {
  const base = load('oblique-layers.json');
  const { report } = buildReport(base.points, PLANES[0].plane, PLANES[0].options, base);
  const text = stableStringify(report);
  // No per-point index, sequence number or ordering hash may appear.
  assert.doesNotMatch(text, /inputIndex|sequenceNumber|orderDigest|ordering/i);
  // Every point list is lexicographically sorted.
  for (const cell of report.cells) assert.deepEqual(cell.pointIds, [...cell.pointIds].sort());
});

test('boundary audit lists every point on the boundary and the two counts differ by exactly that many', () => {
  const base = load('oblique-layers.json');
  // Construct points exactly on the boundary at z = +/- thickness/2.
  const points = [
    { id: 'on-plus', x: 0, y: 0, z: 6, r: 1, g: 2, b: 3 },
    { id: 'on-minus', x: 0, y: 0, z: -6, r: 1, g: 2, b: 3 },
    { id: 'inside', x: 0, y: 0, z: 0, r: 1, g: 2, b: 3 },
  ];
  const plane = planeFromAngles({ x: 0, y: 0, z: 0 }, 0, 90);
  const { report } = buildReport(points, plane, { thickness: 12, cellSize: 1 }, {});
  assert.deepEqual(report.boundaryAudit.pointsOnBoundary.map((entry) => entry.id), ['on-minus', 'on-plus']);
  assert.equal(report.boundaryAudit.insideInclusive, 3);
  assert.equal(report.boundaryAudit.insideExclusive, 1);
  assert.equal(report.boundaryAudit.difference, 2);
  assert.match(report.boundaryAudit.note, /listed above/);

  // No boundary hits: the two policies agree, and the report says so.
  const emptyBoundary = buildReport(base.points, planeFromAngles({ x: 0, y: 0, z: 77.3 }, 0, 90), { thickness: 0.7, cellSize: 4 }, base);
  if (emptyBoundary.report.boundaryAudit.pointsOnBoundary.length === 0) {
    assert.equal(emptyBoundary.report.boundaryAudit.insideInclusive, emptyBoundary.report.boundaryAudit.insideExclusive);
    assert.match(emptyBoundary.report.boundaryAudit.note, /same set/);
  }
});

test('switching boundary mode can only change the boundary points', () => {
  const base = load('oblique-layers.json');
  const plane = planeFromAngles({ x: 0, y: 0, z: 40 }, 0, 90);
  const inclusive = buildReport(base.points, plane, { thickness: 10, cellSize: 5 }, base);
  const exclusive = buildReport(base.points, plane, { thickness: 10, cellSize: 5, boundary: 'exclusive' }, base);
  const boundaryIds = inclusive.report.boundaryAudit.pointsOnBoundary.map((entry) => entry.id);
  const inInclusive = inclusive.report.cells.flatMap((cell) => cell.pointIds);
  const inExclusive = exclusive.report.cells.flatMap((cell) => cell.pointIds);
  const removed = inInclusive.filter((id) => !inExclusive.includes(id));
  assert.deepEqual(removed.sort(), boundaryIds.map((id) => id).sort());
});

test('report statistics are self-consistent', () => {
  const base = load('oblique-layers.json');
  for (const { plane, options } of PLANES) {
    const { report, slice, raster } = buildReport(base.points, plane, options, base);
    assert.equal(report.statistics.insidePoints, slice.inside.length);
    assert.equal(report.statistics.occupiedCells, slice.cells.length);
    assert.equal(report.statistics.emptyCells, raster.emptyPixels);
    assert.equal(report.statistics.rasterPixels, slice.gridWidth * slice.gridHeight);
    const counted = report.cells.reduce((sum, cell) => sum + cell.count, 0);
    assert.equal(counted, report.statistics.insidePoints);
    assert.equal(report.cells.length, report.statistics.occupiedCells);
    assert.ok(report.statistics.maxCellCount >= 1);
  }
});

test('report cells are sorted by v then u', () => {
  const base = load('oblique-layers.json');
  const { report } = buildReport(base.points, PLANES[1].plane, PLANES[1].options, base);
  for (let i = 1; i < report.cells.length; i += 1) {
    const prev = report.cells[i - 1].cell;
    const cur = report.cells[i].cell;
    assert.ok(prev.v < cur.v || (prev.v === cur.v && prev.u < cur.u));
  }
});

test('repeated samples are visible in count mode and nearest mode tie counts', () => {
  const base = load('oblique-layers.json');
  const { report } = buildReport(base.points, planeFromAngles({ x: 0, y: 0, z: 40 }, 0, 90), { thickness: 26, cellSize: 6, display: 'count' }, base);
  const stacked = report.cells.filter((cell) => cell.count > 1);
  assert.ok(stacked.length > 0, 'fixture must contain stacked points at this slice');
  const withTies = stacked.filter((cell) => cell.nearest.tiedAtNearestDepth > 1);
  assert.ok(withTies.length > 0, 'some cells must have equal-depth repeated samples');
  // Count-mode accumulated colour must match the recorded raw sums.
  for (const cell of stacked) {
    for (const channel of ['r', 'g', 'b']) {
      const raw = cell.accumulatedColor.rawSum[channel];
      const shown = cell.accumulatedColor[channel];
      assert.equal(shown, Math.min(255, raw));
    }
    assert.equal(cell.accumulatedColor.saturated, Object.values(cell.accumulatedColor.rawSum).some((value) => value > 255));
  }
});

test('a very large raster is capped without dropping slab points', () => {
  const points = [];
  let index = 0;
  for (let x = -10000; x <= 10000; x += 25) {
    for (let y = -10000; y <= 10000; y += 250) {
      points.push({ id: `g${index}`, x, y, z: 0, r: 1, g: 2, b: 3 });
      index += 1;
    }
  }
  const plane = planeFromAngles({ x: 0, y: 0, z: 0 }, 0, 90);
  const { report } = buildReport(points, plane, { thickness: 60, cellSize: 1 }, {});
  assert.equal(report.statistics.droppedFromRaster, 0);
  assert.ok(report.slice.raster.gridWidth <= 4096);
  assert.ok(report.slice.raster.clamped);
  assert.equal(report.statistics.insidePoints, points.length);
});

test('stableStringify sorts keys and rejects non-finite numbers', () => {
  assert.equal(stableStringify({ b: 1, a: [2, 3] }), '{\n  "a": [\n    2,\n    3\n  ],\n  "b": 1\n}');
  assert.throws(() => stableStringify({ x: NaN }), /non-finite/);
});

test('datasetDigest ignores order but detects content changes', () => {
  const points = [
    { id: 'a', x: 1, y: 2, z: 3, r: 4, g: 5, b: 6 },
    { id: 'b', x: 7, y: 8, z: 9, r: 10, g: 11, b: 12 },
  ];
  assert.equal(datasetDigest(points), datasetDigest([...points].reverse()));
  const changed = [{ ...points[0], r: 99 }, points[1]];
  assert.notEqual(datasetDigest(points), datasetDigest(changed));
});
