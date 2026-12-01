// End-to-end verification on the self-generated oblique-layer dataset.
// Run with: npm run verify
// Writes its artifacts into a fresh directory under the system temp folder.

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeObliqueLayers } from '../src/synthetic.js';
import { buildSliceGrid, computeSlice, slicePoints } from '../src/slicer.js';
import { buildSliceReport, hitRows, stableHash, toPpm } from '../src/report.js';

const checks = [];
function check(name, fn) {
  try {
    fn();
    checks.push({ name, ok: true });
    console.log(`  PASS  ${name}`);
  } catch (error) {
    checks.push({ name, ok: false, error });
    console.log(`  FAIL  ${name}\n        ${error.message}`);
  }
}

function shuffled(array) {
  // Deterministic shuffle (no Math.random) so a failure is reproducible.
  const copy = [...array];
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const swapAt = (index * 31 + 7) % (index + 1);
    [copy[index], copy[swapAt]] = [copy[swapAt], copy[index]];
  }
  return copy;
}

console.log('point-slice verification on synthetic oblique layers');
const dataset = makeObliqueLayers();
console.log(`dataset: ${dataset.allPoints.length} points `
  + `(${dataset.meta.duplicateCount} exact duplicates, ${dataset.meta.noisePoints} off-layer noise)`);

const workdir = mkdtempSync(join(tmpdir(), 'point-slice-verify-'));
console.log(`artifacts: ${workdir}`);

// 1. Moving the plane sweeps through distinct layers.
check('moving the plane selects different layers', () => {
  const offsets = [-3, 0, 3, 6];
  const signatures = offsets.map((offset) => {
    const result = computeSlice(dataset.allPoints, {
      thickness: 1,
      planeOffset: offset,
      cellSize: 1,
    });
    return { offset, count: result.count, hash: stableHash(result.grid.cells) };
  });
  const distinct = new Set(signatures.map((item) => item.hash));
  assert.ok(distinct.size >= 3, `expected >=3 distinct slices, got ${distinct.size}`);
  assert.ok(signatures.every((item) => item.count > 0), 'every plane offset should hit a layer');
  writeFileSync(join(workdir, 'sweep-offsets.json'), `${JSON.stringify(signatures, null, 2)}\n`);
});

// 2. Growing thickness can only add points.
check('thicker slabs are supersets of thinner slabs', () => {
  const thin = slicePoints(dataset.allPoints, { thickness: 0.5 });
  const thick = slicePoints(dataset.allPoints, { thickness: 4 });
  assert.ok(thick.count > thin.count);
  const thinCids = new Set(thin.records.map((record) => record.cid));
  for (const record of thick.records) thinCids.delete(record.cid);
  assert.equal(thinCids.size, 0, 'every thin-slab point must remain inside the thick slab');
});

// 3. Duplicate samples accumulate in count mode and stay visible in nearest mode.
check('exact duplicates double cell counts in accumulate mode', () => {
  const baseOnly = dataset.points;
  const withDuplicates = dataset.allPoints;
  const slab = { thickness: 2 };
  // Only duplicates that themselves fall inside the slab can add counts.
  const duplicatesInside = slicePoints(dataset.duplicates, slab).count;
  assert.ok(duplicatesInside > 0, 'the reference slab should contain some duplicates');
  const gridBase = buildSliceGrid(slicePoints(baseOnly, slab).records, {
    cellSize: 1,
    mode: 'accumulate',
  });
  const gridDup = buildSliceGrid(slicePoints(withDuplicates, slab).records, {
    cellSize: 1,
    mode: 'accumulate',
  });
  const extra = gridDup.cells.reduce((sum, cell) => sum + cell.count, 0)
    - gridBase.cells.reduce((sum, cell) => sum + cell.count, 0);
  assert.equal(extra, duplicatesInside);
  // Nearest mode never changes color just because a duplicate was appended.
  const nearestBase = buildSliceGrid(slicePoints(baseOnly, { thickness: 2 }).records, { cellSize: 1 });
  const nearestDup = buildSliceGrid(slicePoints(withDuplicates, { thickness: 2 }).records, { cellSize: 1 });
  assert.deepEqual(
    nearestBase.cells.map((cell) => [cell.column, cell.row, cell.r, cell.g, cell.b]),
    nearestDup.cells.map((cell) => [cell.column, cell.row, cell.r, cell.g, cell.b]),
  );
});

// 4. Permutation invariance: shuffled input yields the same report and raster.
check('input permutation leaves report hash and cells identical', () => {
  const options = {
    planeOrigin: [1, -1, 2],
    planeNormal: [0.3, -0.4, 1],
    planeHint: [1, 0, 0],
    thickness: 1.6,
    cellSize: 1,
    boundaryRule: 'half-open',
  };
  const reportOf = (data, mode) => {
    const result = computeSlice(data, { ...options, mode });
    return buildSliceReport({ selection: result, grid: result.grid, mode, sourceName: 'synth' });
  };
  for (const mode of ['nearest', 'accumulate']) {
    const a = reportOf(dataset.allPoints, mode);
    const b = reportOf(shuffled(dataset.allPoints), mode);
    assert.equal(a.contentHash, b.contentHash, `${mode}: hash changed under permutation`);
    assert.deepEqual(a.cells, b.cells, `${mode}: cells changed under permutation`);
  }
});

// 5. Boundary rules are reviewable: points on the faces behave per the rule.
check('boundary rules distinguish face points', () => {
  const facePoints = [
    { x: 0, y: 0, z: -1, r: 1, g: 1, b: 1 },
    { x: 0, y: 0, z: 0, r: 2, g: 2, b: 2 },
    { x: 0, y: 0, z: 1, r: 3, g: 3, b: 3 },
  ];
  const counts = Object.fromEntries(
    ['closed', 'half-open', 'open'].map((boundaryRule) => [
      boundaryRule,
      slicePoints(facePoints, { thickness: 2, boundaryRule }).count,
    ]),
  );
  assert.deepEqual(counts, { closed: 3, 'half-open': 2, open: 1 });
});

// 6. Empty regions stay empty: no cells and an all-background raster.
check('data-free regions produce no cells and no black pixels', () => {
  const result = computeSlice(dataset.allPoints, {
    thickness: 0.4,
    cellSize: 1,
    bounds: { origin: [-50, -50], size: [10, 10] }, // far from every layer point
  });
  assert.equal(result.grid.cells.length, 0);
  const ppm = toPpm(result.grid, { pixelsPerCell: 2, background: [255, 255, 255] });
  const headerEnd = ppm.indexOf(10, ppm.indexOf(10, ppm.indexOf(10) + 1) + 1) + 1;
  const pixels = ppm.slice(headerEnd);
  assert.ok(pixels.every((byte) => byte === 255), 'empty raster must be entirely background');
  writeFileSync(join(workdir, 'empty-region.ppm'), ppm);
});

// 7. Reverse lookup: every reported cell resolves back to real source rows.
check('cell hits resolve to the exact source points', () => {
  const result = computeSlice(dataset.allPoints, { thickness: 2, cellSize: 1, mode: 'accumulate' });
  assert.ok(result.grid.cells.length > 0);
  const cell = result.grid.cells[Math.floor(result.grid.cells.length / 2)];
  const rows = hitRows(result.records, cell.cids);
  assert.equal(rows.length, cell.count);
  const source = dataset.allPoints;
  for (const hit of rows) {
    const original = source[hit.row];
    assert.ok(original, `source row ${hit.row} does not exist`);
    assert.equal(original.x, hit.x);
    assert.equal(original.r, hit.r);
    // The reported point must really fall inside this cell's half-open bin.
    const column = Math.floor((hit.u - result.grid.origin[0]) / result.grid.cellSize);
    const row = Math.floor((hit.v - result.grid.origin[1]) / result.grid.cellSize);
    assert.equal(column, cell.column);
    assert.equal(row, cell.row);
  }
  writeFileSync(join(workdir, 'hit-sample.json'), `${JSON.stringify(rows, null, 2)}\n`);
});

// 8. A full report + PPM pair is exported for the reference slice.
check('reference slice exports report and raster', () => {
  const result = computeSlice(dataset.allPoints, {
    thickness: 1.5,
    cellSize: 1,
    mode: 'nearest',
    boundaryRule: 'closed',
  });
  const report = buildSliceReport({
    selection: result,
    grid: result.grid,
    mode: 'nearest',
    sourceName: 'synthetic-oblique-layers',
  });
  writeFileSync(join(workdir, 'reference.report.json'), `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(join(workdir, 'reference.ppm'), toPpm(result.grid, { pixelsPerCell: 4 }));
  const reread = JSON.parse(readFileSync(join(workdir, 'reference.report.json'), 'utf8'));
  assert.match(reread.contentHash, /^[0-9a-f]{8}$/);
  assert.equal(reread.pointCount, result.count);
});

const failed = checks.filter((item) => !item.ok);
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed; artifacts in ${workdir}`);
if (failed.length) {
  rmSync(workdir, { recursive: true, force: true });
  process.exit(1);
}
