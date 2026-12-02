import { test } from 'node:test';
import assert from 'node:assert/strict';

import { planeFromAngles } from '../src/geometry.js';
import { slicePoints } from '../src/slice.js';
import { buildRaster } from '../src/raster.js';

const flatPlane = (z) => planeFromAngles({ x: 0, y: 0, z }, 0, 90);

function pointsAtDepths(depths) {
  return depths.map((d, index) => ({ id: `q${index}`, x: index * 2, y: index * 2, z: d, r: 10 + index, g: 20 + index, b: 30 + index }));
}

test('empty cells are transparent in gap mode and never opaque black', () => {
  const points = [
    { id: 'a', x: 0, y: 0, z: 0, r: 10, g: 20, b: 30 },
    { id: 'b', x: 40, y: 30, z: 0, r: 20, g: 30, b: 40 },
  ];
  const slice = slicePoints(points, flatPlane(0), { thickness: 2, cellSize: 5 });
  const raster = buildRaster(slice, { withEmpty: 'gap' });
  assert.ok(raster.emptyPixels > 0);
  for (let py = 0; py < raster.height; py += 1) {
    for (let px = 0; px < raster.width; px += 1) {
      const hit = raster.pixelToCell(px, py);
      if (hit.kind !== 'empty') continue;
      assert.equal(hit.pixel.a, 0, 'empty pixel must be fully transparent');
      assert.notEqual(hit.pixel.a, 255);
    }
  }
});

test('empty cells are a pale checker in marker mode, still not opaque black', () => {
  const points = [
    { id: 'a', x: 0, y: 0, z: 0, r: 10, g: 20, b: 30 },
    { id: 'b', x: 40, y: 30, z: 0, r: 20, g: 30, b: 40 },
  ];
  const slice = slicePoints(points, flatPlane(0), { thickness: 2, cellSize: 5 });
  const raster = buildRaster(slice, { withEmpty: 'marker' });
  for (let py = 0; py < raster.height; py += 1) {
    for (let px = 0; px < raster.width; px += 1) {
      const hit = raster.pixelToCell(px, py);
      if (hit.kind !== 'empty') continue;
      const luminance = hit.pixel.r + hit.pixel.g + hit.pixel.b;
      assert.ok(luminance > 100, 'marker must be visibly light, not near-black');
    }
  }
  // Two distinct tones make it read as a checker, not as data.
  const tones = new Set();
  for (let py = 0; py < raster.height; py += 1) {
    for (let px = 0; px < raster.width; px += 1) {
      const hit = raster.pixelToCell(px, py);
      if (hit.kind === 'empty') tones.add(`${hit.pixel.r},${hit.pixel.g},${hit.pixel.b}`);
    }
  }
  assert.equal(tones.size, 2);
});

test('nearest mode pixel equals the nearest point colour', () => {
  const points = [
    { id: 'near', x: 0, y: 0, z: 1, r: 200, g: 10, b: 40 },
    { id: 'far', x: 0, y: 0, z: -4, r: 10, g: 200, b: 40 },
  ];
  const slice = slicePoints(points, flatPlane(0), { thickness: 10, cellSize: 5, display: 'nearest' });
  const raster = buildRaster(slice);
  const cell = slice.cells[0];
  const hit = raster.pixelToCell(cell.cellU * 1, slice.gridHeight - 1 - cell.cellV);
  assert.equal(hit.kind, 'data');
  assert.deepEqual({ r: hit.pixel.r, g: hit.pixel.g, b: hit.pixel.b }, { r: 200, g: 10, b: 40 });
});

test('count mode clamps accumulated sums and records saturation', () => {
  const points = [
    { id: 'a', x: 0, y: 0, z: 0, r: 200, g: 200, b: 200 },
    { id: 'b', x: 0, y: 0, z: 1, r: 200, g: 200, b: 200 },
  ];
  const slice = slicePoints(points, flatPlane(0), { thickness: 10, cellSize: 5, display: 'count' });
  const raster = buildRaster(slice);
  const cell = raster.cellTable[0];
  assert.equal(cell.r, 255);
  assert.equal(cell.sumR, 400);
  assert.equal(cell.saturated, true);
});

test('pixelToCell reports outside coordinates without inventing data', () => {
  const points = pointsAtDepths([0]);
  const slice = slicePoints(points, flatPlane(0), { thickness: 2, cellSize: 5 });
  const raster = buildRaster(slice);
  assert.equal(raster.pixelToCell(-1, 0).kind, 'outside');
  assert.equal(raster.pixelToCell(0, -1).kind, 'outside');
  assert.equal(raster.pixelToCell(raster.width, 0).kind, 'outside');
  assert.equal(raster.pixelToCell(0.5, 2).kind, 'outside');
});

test('cellFromPointId inverts the point -> cell mapping', () => {
  const points = pointsAtDepths([0, 0, 4]);
  const slice = slicePoints(points, flatPlane(0), { thickness: 2, cellSize: 5 });
  const raster = buildRaster(slice);
  const cell = raster.cellFromPointId('q0');
  assert.ok(cell);
  assert.equal(cell.cellU, 0);
  assert.equal(cell.cellV, 0);
  assert.equal(raster.pointToCell.get('q0').count >= 1, true);
  assert.equal(raster.cellFromPointId('does-not-exist'), null);
});

test('scale repeats pixels without changing cell semantics', () => {
  const points = pointsAtDepths([0]);
  const slice = slicePoints(points, flatPlane(0), { thickness: 2, cellSize: 5 });
  const raster = buildRaster(slice, { scale: 2 });
  assert.equal(raster.width, slice.gridWidth * 2);
  assert.equal(raster.height, slice.gridHeight * 2);
  const cell = slice.cells[0];
  const a = raster.pixelToCell(cell.cellU * 2, (slice.gridHeight - 1 - cell.cellV) * 2);
  const b = raster.pixelToCell(cell.cellU * 2 + 1, (slice.gridHeight - 1 - cell.cellV) * 2 + 1);
  assert.equal(a.kind, 'data');
  assert.equal(b.kind, 'data');
  const rgb = ({ r, g, b, a: alpha }) => ({ r, g, b, a: alpha });
  assert.deepEqual(rgb(a.pixel), rgb(b.pixel));
  assert.deepEqual(a.points, b.points);
});

test('row 0 is the highest v so the image is not upside down', () => {
  // Two points at different v; the one with larger v must be in the lower row.
  const points = [
    { id: 'lowV', x: 0, y: -5, z: 0, r: 1, g: 2, b: 3 },
    { id: 'highV', x: 0, y: 5, z: 0, r: 4, g: 5, b: 6 },
  ];
  const slice = slicePoints(points, flatPlane(0), { thickness: 2, cellSize: 1 });
  const raster = buildRaster(slice);
  const low = raster.cellFromPointId('lowV');
  const high = raster.cellFromPointId('highV');
  assert.ok(high.row < low.row);
});

test('raster data is permutation invariant', () => {
  const points = pointsAtDepths([-1, 0, 1, 2]);
  const a = buildRaster(slicePoints(points, flatPlane(0), { thickness: 6, cellSize: 1 }));
  const b = buildRaster(slicePoints([...points].reverse(), flatPlane(0), { thickness: 6, cellSize: 1 }));
  assert.deepEqual(Array.from(a.data), Array.from(b.data));
});

test('invalid raster options are rejected', () => {
  const slice = slicePoints(pointsAtDepths([0]), flatPlane(0), { thickness: 2, cellSize: 5 });
  assert.throws(() => buildRaster(slice, { withEmpty: 'black' }), /withEmpty/);
  assert.throws(() => buildRaster(slice, { scale: 0 }), /scale/);
  assert.throws(() => buildRaster(slice, { scale: 1.5 }), /scale/);
});
