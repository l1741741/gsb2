import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BOUNDARY_RULES,
  buildSliceGrid,
  canonicalize,
  computeSlice,
  isInsideSlab,
  signedDistance,
  slicePoints,
} from '../src/slicer.js';
import { makeObliqueLayers } from '../src/synthetic.js';

const red = (x, y, z, row = 0) => ({ x, y, z, r: 200, g: 10, b: 10, row });

test('canonicalize sorts by position and color and is permutation invariant', () => {
  const a = [
    { x: 2, y: 0, z: 0, r: 1, g: 2, b: 3 },
    { x: 1, y: 0, z: 0, r: 1, g: 2, b: 3 },
    { x: 1, y: 0, z: 0, r: 1, g: 2, b: 3 },
  ];
  const shuffled = [a[2], a[0], a[1]];

  const first = canonicalize(a).map(({ row, ...rest }) => rest);
  const second = canonicalize(shuffled).map(({ row, ...rest }) => rest);
  assert.deepEqual(first, second);
  // The two identical points retain their original rows for tie-breaking.
  assert.deepEqual(canonicalize(shuffled).slice(0, 2).map((point) => point.row), [0, 2]);
});

test('slice plane at the origin with a z normal measures depth as signed z', () => {
  const points = [red(0, 0, 0.5), red(1, 1, -0.5), red(2, 2, 2)];
  const result = slicePoints(points, {
    planeOrigin: [0, 0, 0],
    planeNormal: [0, 0, 1],
    thickness: 1,
    boundaryRule: 'closed',
  });

  assert.equal(result.count, 2);
  assert.deepEqual(result.records.map((record) => round(record.depth)).sort(), [-0.5, 0.5]);
  // In-plane coordinates are reported alongside depth.
  const atHalf = result.records.find((record) => record.depth > 0);
  assert.deepEqual([round(atHalf.u), round(atHalf.v)], [0, 0]);
});

test('boundary rules decide whether points exactly on the faces count', () => {
  const points = [red(0, 0, -1), red(0, 0, 0), red(0, 0, 1)];
  const options = { planeNormal: [0, 0, 1], thickness: 2 };

  const closed = slicePoints(points, { ...options, boundaryRule: 'closed' });
  assert.equal(closed.count, 3);

  const halfOpen = slicePoints(points, { ...options, boundaryRule: 'half-open' });
  assert.deepEqual(halfOpen.records.map((record) => record.depth), [-1, 0]);

  const open = slicePoints(points, { ...options, boundaryRule: 'open' });
  assert.deepEqual(open.records.map((record) => record.depth), [0]);

  assert.deepEqual(BOUNDARY_RULES, ['closed', 'half-open', 'open']);
  assert.throws(() => isInsideSlab(0, 1, 'nope'), /boundaryRule/);
});

test('thickness growth only adds points, and moving the plane sweeps layers', () => {
  const dataset = makeObliqueLayers({ duplicateEvery: 0, noisePoints: 0 });
  const base = {
    planeOrigin: [0, 0, 0],
    planeNormal: [0, 0, 1],
    boundaryRule: 'closed',
  };

  const thin = slicePoints(dataset.points, { ...base, thickness: 0.5 });
  const thick = slicePoints(dataset.points, { ...base, thickness: 4 });
  assert.ok(thick.count > thin.count);
  const thinCids = new Set(thin.records.map((record) => record.cid));
  assert.ok(thin.records.every((record) => thick.records.some((other) => other.cid === record.cid)));
  assert.equal(thinCids.size, thin.count);

  const moved = slicePoints(dataset.points, { ...base, thickness: 0.5, planeOffset: 4 });
  assert.notDeepEqual(
    moved.records.map((record) => record.cid).sort(),
    thin.records.map((record) => record.cid).sort(),
  );
});

test('tilted plane and thickness reproduce the same slice after input permutation', () => {
  const dataset = makeObliqueLayers();
  const shuffled = [...dataset.allPoints].reverse();
  const options = {
    planeOrigin: [1, -2, 3],
    planeNormal: [0.3, -0.4, 1],
    planeHint: [1, 0, 0],
    thickness: 1.6,
    cellSize: 1,
    mode: 'accumulate',
    boundaryRule: 'half-open',
  };

  const a = computeSlice(dataset.allPoints, options);
  const b = computeSlice(shuffled, options);

  assert.equal(a.count, b.count);
  assert.equal(a.grid.cells.length, b.grid.cells.length);
  assert.deepEqual(
    a.grid.cells.map((cell) => [cell.column, cell.row, cell.count, cell.r, cell.g, cell.b]),
    b.grid.cells.map((cell) => [cell.column, cell.row, cell.count, cell.r, cell.g, cell.b]),
  );
  // Cid sets per cell are identical sets even though canonical cids are
  // assigned in sorted order (which is itself permutation independent).
  for (const cellA of a.grid.cells) {
    const cellB = b.grid.cells.find((cell) => cell.column === cellA.column && cell.row === cellA.row);
    assert.deepEqual([...cellA.cids].sort(), [...cellB.cids].sort());
  }
});

test('nearest mode picks smallest |depth| with deterministic tie-breaking', () => {
  const points = [
    { x: 0, y: 0, z: 0.4, r: 10, g: 0, b: 0 },
    { x: 0.2, y: 0.2, z: -0.4, r: 20, g: 0, b: 0 },
    { x: 0.1, y: 0.1, z: 0.1, r: 30, g: 0, b: 0 },
  ];
  const result = buildSliceGrid(slicePoints(points, { thickness: 2 }).records, {
    cellSize: 1,
    mode: 'nearest',
  });
  assert.equal(result.cells.length, 1);
  assert.equal(result.cells[0].count, 3);
  assert.equal(result.cells[0].r, 30);
  assert.equal(round(result.cells[0].depth), 0.1);
});

test('accumulate mode counts duplicates and averages colors', () => {
  const points = [
    { x: 0, y: 0, z: 0, r: 0, g: 0, b: 0 },
    { x: 0, y: 0, z: 0, r: 0, g: 0, b: 0 },
    { x: 0, y: 0, z: 0, r: 100, g: 100, b: 100 },
  ];
  const result = buildSliceGrid(slicePoints(points, { thickness: 1 }).records, {
    cellSize: 1,
    mode: 'accumulate',
  });
  assert.equal(result.cells[0].count, 3);
  assert.deepEqual([result.cells[0].r, result.cells[0].g, result.cells[0].b], [33, 33, 33]);
  assert.equal(result.cells[0].depthMin, 0);
  assert.equal(result.cells[0].depthMax, 0);
});

test('grid binning is half-open and points outside explicit bounds are excluded', () => {
  const points = [red(0, 0, 0), red(0.4, 0.4, 0), red(1, 1, 0)];
  const records = slicePoints(points, { thickness: 1 }).records;
  const grid = buildSliceGrid(records, {
    cellSize: 1,
    bounds: { origin: [0, 0], size: [1, 1] },
  });
  assert.equal(grid.columns, 1);
  assert.equal(grid.rows, 1);
  assert.equal(grid.cells.length, 1);
  assert.equal(grid.cells[0].count, 2); // the (1,1) point bins to cell (1,1) and is dropped
});

test('a slab with no hits yields an empty grid, not black-filled cells', () => {
  const result = computeSlice([red(0, 0, 10)], {
    thickness: 0.1,
    cellSize: 1,
    bounds: { origin: [0, 0], size: [4, 4] },
  });
  assert.equal(result.count, 0);
  assert.deepEqual(result.grid.cells, []);
  assert.equal(result.grid.columns, 4);
  assert.equal(result.grid.rows, 4);
});

test('auto bounds never drop the minimum point when its coordinate rounds up', () => {
  // The minimum u (0.123456789) must floor the grid origin, not round it up,
  // otherwise this point bins to column -1 and silently disappears.
  const points = [
    { x: 0.123456789, y: 0.5, z: 0, r: 1, g: 2, b: 3 },
    { x: 2, y: 2, z: 0, r: 4, g: 5, b: 6 },
  ];
  const result = computeSlice(points, { thickness: 1, cellSize: 1 });
  assert.equal(result.count, 2);
  assert.equal(result.grid.cells.length, 2);
  const total = result.grid.cells.reduce((sum, cell) => sum + cell.count, 0);
  assert.equal(total, 2);
});

test('signed distance follows the plane normal and a tilted plane uses its frame', () => {
  const frame = {
    origin: [0, 0, 0],
    normal: [0, 0, 1],
    u: [1, 0, 0],
    v: [0, 1, 0],
  };
  assert.equal(signedDistance(red(0, 0, 2), frame), 2);
  const tilted = slicePoints([red(1, 0, -1)], {
    planeOrigin: [0, 0, 0],
    planeNormal: [1, 0, 1],
    thickness: 0.01,
  });
  // Point (1,0,-1) lies exactly on the plane x + z = 0 -> depth 0, included.
  assert.equal(tilted.count, 1);
  assert.equal(round(tilted.records[0].depth), 0);
});

function round(value) {
  return Math.round(value * 1e6) / 1e6;
}
