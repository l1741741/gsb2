import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  parsePointFile,
  parsePointJson,
  parsePointCsv,
  normalizePoints,
  fnv1a32,
} from '../src/points.js';

test('normalise accepts position/color objects', () => {
  const data = normalizePoints({
    name: 'sample',
    units: 'mm',
    points: [
      { id: 'a', position: { x: 1, y: 2, z: 3 }, color: { r: 10, g: 20, b: 30 } },
    ],
  });
  assert.equal(data.name, 'sample');
  assert.equal(data.units, 'mm');
  assert.equal(data.points.length, 1);
  assert.deepEqual(data.points[0], { id: 'a', x: 1, y: 2, z: 3, r: 10, g: 20, b: 30 });
});

test('normalise accepts flat x/y/z, [x,y,z] position, hex color and rgb array', () => {
  const data = normalizePoints([
    { x: 1, y: 2, z: 3, color: '#ff8000' },
    { position: [4, 5, 6], color: [1, 2, 3] },
  ]);
  assert.deepEqual(data.points[0], { id: data.points[0].id, x: 1, y: 2, z: 3, r: 255, g: 128, b: 0 });
  assert.deepEqual(data.points[1], { id: data.points[1].id, x: 4, y: 5, z: 6, r: 1, g: 2, b: 3 });
});

test('derived ids are permutation invariant and unique for identical records', () => {
  const a = normalizePoints([
    { position: { x: 1, y: 0, z: 0 }, color: [1, 2, 3] },
    { position: { x: 1, y: 0, z: 0 }, color: [1, 2, 3] },
    { position: { x: 2, y: 0, z: 0 }, color: [4, 5, 6] },
  ]);
  const b = normalizePoints([
    { position: { x: 2, y: 0, z: 0 }, color: [4, 5, 6] },
    { position: { x: 1, y: 0, z: 0 }, color: [1, 2, 3] },
    { position: { x: 1, y: 0, z: 0 }, color: [1, 2, 3] },
  ]);
  assert.deepEqual(a.points.map((point) => point.id).sort(), b.points.map((point) => point.id).sort());
  assert.equal(new Set(a.points.map((point) => point.id)).size, 3);
  assert.equal(a.idSource, 'derived');
});

test('explicit duplicate ids are rejected', () => {
  assert.throws(
    () => normalizePoints([
      { id: 'x', position: { x: 0, y: 0, z: 0 }, color: [1, 2, 3] },
      { id: 'x', position: { x: 1, y: 0, z: 0 }, color: [1, 2, 3] },
    ]),
    /duplicate point id/,
  );
});

test('non-numeric positions and out-of-range colours are rejected', () => {
  assert.throws(
    () => normalizePoints([{ position: { x: 'a', y: 0, z: 0 }, color: [1, 2, 3] }]),
    /finite number/,
  );
  assert.throws(
    () => normalizePoints([{ position: { x: 0, y: 0, z: 0 }, color: [300, 2, 3] }]),
    /between 0 and 255/,
  );
});

test('empty input is rejected rather than silently producing an empty image', () => {
  assert.throws(() => normalizePoints({ points: [] }), /empty/);
});

test('CSV import requires the six numeric columns and keeps ids', () => {
  const text = 'id,x,y,z,r,g,b\none,1,2,3,10,20,30\ntwo,4,5,6,40,50,60\n';
  const data = parsePointCsv(text);
  assert.deepEqual(data.points.map((point) => point.id), ['one', 'two']);
  assert.deepEqual(data.points[1], { id: 'two', x: 4, y: 5, z: 6, r: 40, g: 50, b: 60 });
});

test('CSV parser handles quoted fields containing commas', () => {
  const text = 'id,x,y,z,r,g,b\n"a,b",1,2,3,10,20,30\n';
  const data = parsePointCsv(text);
  assert.equal(data.points[0].id, 'a,b');
});

test('CSV import rejects a missing column with a clear message', () => {
  assert.throws(() => parsePointCsv('x,y,z,r,g\n1,2,3,4,5\n'), /missing column "b"/);
});

test('JSON parse errors and malformed files are reported, not ignored', () => {
  assert.throws(() => parsePointJson('{nope'), /invalid point JSON/);
  assert.throws(() => parsePointJson('{"points": 4}'), /points array/);
});

test('parsePointFile dispatches on extension', () => {
  const json = parsePointFile('[{"x":0,"y":0,"z":0,"color":[0,0,0]}]', 'a.json');
  assert.equal(json.points.length, 1);
  const csv = parsePointFile('x,y,z,r,g,b\n0,0,0,0,0,0\n', 'a.csv');
  assert.equal(csv.points.length, 1);
});

test('fnv1a32 is stable and matches the fixture generator', () => {
  // Value printed by tools/generate-fixtures.mjs for the same string.
  assert.equal(fnv1a32('oblique-layers'), 0xcbdba195);
});
