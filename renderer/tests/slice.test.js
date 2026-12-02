import { test } from 'node:test';
import assert from 'node:assert/strict';

import { planeFromAngles, planeBasis, planeCoordinates } from '../src/geometry.js';
import { slicePoints, insideDistance, boundaryPoints, validateSliceOptions } from '../src/slice.js';

const flatPlane = (z) => planeFromAngles({ x: 0, y: 0, z }, 0, 90);

function pointsAtDepths(depths) {
  return depths.map((d, index) => ({ id: `q${index}`, x: index * 2, y: index * 2, z: d, r: 10, g: 20, b: 30 }));
}

test('slice selects a closed slab around the plane', () => {
  // thickness 10 => half-thickness 5; |d| = 5 is the boundary and is included.
  const points = pointsAtDepths([-11, -5, 0, 5, 10]);
  const slice = slicePoints(points, flatPlane(0), { thickness: 10, cellSize: 5 });
  const ids = slice.inside.map((entry) => entry.point.id);
  assert.deepEqual(ids, ['q1', 'q2', 'q3']);
  assert.equal(slice.counts.inside, 3);
});

test('boundary policy: inclusive includes |d| = t/2, exclusive excludes it', () => {
  const points = pointsAtDepths([-5, 0, 5]);
  const inclusive = slicePoints(points, flatPlane(0), { thickness: 10, cellSize: 5, boundary: 'inclusive' });
  const exclusive = slicePoints(points, flatPlane(0), { thickness: 10, cellSize: 5, boundary: 'exclusive' });
  assert.equal(inclusive.counts.inside, 3);
  assert.equal(exclusive.counts.inside, 1);
});

test('the boundary set is exactly the difference between the two policies', () => {
  const points = pointsAtDepths([-5, -2, 0, 2, 5, 5.0001]);
  const options = { thickness: 10, cellSize: 5, boundary: 'inclusive' };
  const onBoundary = boundaryPoints(points, flatPlane(0), options);
  assert.deepEqual(onBoundary.map((entry) => entry.id), ['q0', 'q4']);
  const inclusive = slicePoints(points, flatPlane(0), options).counts.inside;
  const exclusive = slicePoints(points, flatPlane(0), { ...options, boundary: 'exclusive' }).counts.inside;
  assert.equal(inclusive - exclusive, onBoundary.length);
});

test('insideDistance rounds away sub-nanometre cancellation', () => {
  // A value that differs from the half-thickness only by floating error
  // must still be treated as on the boundary.
  assert.equal(insideDistance(5 + 1e-13, 5, 'inclusive'), true);
  assert.equal(insideDistance(5 - 1e-13, 5, 'exclusive'), false);
  assert.equal(insideDistance(6, 5, 'inclusive'), false);
});

test('thickness change grows the selected set monotonically', () => {
  const points = pointsAtDepths([-9, -6, -2, 0, 2, 6, 9]);
  const ladder = [2, 4, 6, 12, 20].map((thickness) => slicePoints(points, flatPlane(0), { thickness, cellSize: 5 }).counts.inside);
  for (let i = 1; i < ladder.length; i += 1) assert.ok(ladder[i] >= ladder[i - 1]);
});

test('translating the plane along its normal shifts the selected set', () => {
  const points = pointsAtDepths([-9, -6, -2, 0, 2, 6, 9]);
  const a = slicePoints(points, flatPlane(0), { thickness: 4, cellSize: 5 }).counts.inside;
  const b = slicePoints(points, flatPlane(6), { thickness: 4, cellSize: 5 }).counts.inside;
  assert.notEqual(a, b);
});

test('nearest mode picks the smallest |d|; ties break by canonical id', () => {
  const points = [
    { id: 'zz', x: 0, y: 0, z: 3, r: 1, g: 0, b: 0 },
    { id: 'aa', x: 0, y: 0, z: -3, r: 2, g: 0, b: 0 },
    { id: 'mm', x: 0, y: 0, z: 1.5, r: 3, g: 0, b: 0 },
  ];
  const slice = slicePoints(points, flatPlane(0), { thickness: 10, cellSize: 5 });
  assert.equal(slice.cells.length, 1);
  const cell = slice.cells[0];
  assert.equal(cell.nearest.point.id, 'mm');
  assert.equal(cell.nearestCount, 1);
  assert.equal(cell.count, 3);

  // Now a genuine |d| tie between 'aa' and 'zz' (both 3).
  const tie = slicePoints([points[0], points[1]], flatPlane(0), { thickness: 10, cellSize: 5 });
  assert.equal(tie.cells[0].nearest.point.id, 'aa');
  assert.equal(tie.cells[0].nearestCount, 2);
});

test('nearest winner is independent of input order', () => {
  const points = [
    { id: 'zz', x: 0, y: 0, z: 3, r: 1, g: 0, b: 0 },
    { id: 'aa', x: 0, y: 0, z: -3, r: 2, g: 0, b: 0 },
  ];
  const a = slicePoints(points, flatPlane(0), { thickness: 10, cellSize: 5 });
  const b = slicePoints([...points].reverse(), flatPlane(0), { thickness: 10, cellSize: 5 });
  assert.equal(a.cells[0].nearest.point.id, b.cells[0].nearest.point.id);
});

test('count mode accumulates integer channel sums', () => {
  const points = [
    { id: 'a', x: 0, y: 0, z: 0, r: 10, g: 20, b: 30 },
    { id: 'b', x: 0, y: 0, z: 1, r: 40, g: 50, b: 60 },
  ];
  const slice = slicePoints(points, flatPlane(0), { thickness: 10, cellSize: 5, display: 'count' });
  const cell = slice.cells[0];
  assert.equal(cell.sumR, 50);
  assert.equal(cell.sumG, 70);
  assert.equal(cell.sumB, 90);
});

test('raster extent comes from the whole data set, not the slab contents', () => {
  const plane = flatPlane(0);
  const basis = planeBasis(plane.normal);
  const points = [
    { id: 'in', x: 0, y: 0, z: 0, r: 0, g: 0, b: 0 },
    { id: 'far', x: 400, y: 0, z: 50, r: 0, g: 0, b: 0 },
  ];
  const slice = slicePoints(points, plane, { thickness: 10, cellSize: 5 });
  const far = planeCoordinates(points[1], plane, basis);
  assert.ok(slice.extent.maxU >= far.u - 1e-9);
  assert.equal(slice.counts.inside, 1);
});

test('oblique plane slices cut a diagonal swath', () => {
  const plane = planeFromAngles({ x: 0, y: 0, z: 30 }, 0, 60);
  const basis = planeBasis(plane.normal);
  const points = [
    { id: 'on', x: 10, y: 0, z: 30 - (10 / Math.tan((60 * Math.PI) / 180)), r: 0, g: 0, b: 0 },
    { id: 'off', x: 10, y: 0, z: 40, r: 0, g: 0, b: 0 },
  ];
  void basis;
  const slice = slicePoints(points, plane, { thickness: 1, cellSize: 5 });
  assert.deepEqual(slice.inside.map((entry) => entry.point.id), ['on']);
});

test('invalid options are rejected', () => {
  assert.throws(() => validateSliceOptions({ thickness: 0, cellSize: 1 }), /thickness/);
  assert.throws(() => validateSliceOptions({ thickness: 1, cellSize: 0 }), /cell size/);
  assert.throws(() => validateSliceOptions({ thickness: 1, cellSize: 1, display: 'heat' }), /display/);
  assert.throws(() => validateSliceOptions({ thickness: 1, cellSize: 1, boundary: 'both' }), /boundary/);
});
