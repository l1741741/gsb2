import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCsv, parsePly, parsePointText } from '../src/importers.js';

test('parseCsv reads positions and 8-bit colors with header aliases', () => {
  const csv = [
    'x,y,z,red,green,blue',
    '1,2,3,255,0,128',
    '4,5,6,10,20,30',
  ].join('\n');
  const points = parseCsv(csv);
  assert.deepEqual(points[0], { x: 1, y: 2, z: 3, r: 255, g: 0, b: 128 });
  assert.deepEqual(points[1], { x: 4, y: 5, z: 6, r: 10, g: 20, b: 30 });
});

test('parseCsv scales 0..1 colors and fills gray when colors are absent', () => {
  const normalized = parseCsv('x,y,z\n0,0,0\n1,1,1');
  assert.deepEqual(normalized[0], { x: 0, y: 0, z: 0, r: 128, g: 128, b: 128 });

  const scaled = parseCsv('x,y,z,r,g,b\n0,0,0,1,0.5,0');
  assert.deepEqual(scaled[0], { x: 0, y: 0, z: 0, r: 255, g: 128, b: 0 });
});

test('parseCsv rejects malformed rows and missing position columns', () => {
  assert.throws(() => parseCsv('a,b,c\n1,2,3'), /x, y and z/);
  assert.throws(() => parseCsv('x,y,z\n1,2'), /expected 3 fields/);
  assert.throws(() => parseCsv('x,y,z\n1,oops,3'), /not a number/);
});

test('parsePly reads an ASCII vertex block with colors', () => {
  const ply = [
    'ply',
    'format ascii 1.0',
    'element vertex 2',
    'property float x',
    'property float y',
    'property float z',
    'property uchar red',
    'property uchar green',
    'property uchar blue',
    'end_header',
    '0 0 0 10 20 30',
    '1 1 1 40 50 60',
  ].join('\n');
  const points = parsePly(ply);
  assert.equal(points.length, 2);
  assert.deepEqual(points[1], { x: 1, y: 1, z: 1, r: 40, g: 50, b: 60 });
});

test('parsePly rejects binary formats and truncated vertex data', () => {
  const binary = ['ply', 'format binary_little_endian 1.0', 'element vertex 0', 'end_header'].join('\n');
  assert.throws(() => parsePly(binary), /ASCII PLY/);

  const truncated = [
    'ply',
    'element vertex 3',
    'property float x',
    'property float y',
    'property float z',
    'end_header',
    '0 0 0',
  ].join('\n');
  assert.throws(() => parsePly(truncated), /3 vertices/);
});

test('parsePointText dispatches on magic content or file extension', () => {
  const minimalPly = [
    'ply',
    'element vertex 0',
    'property float x',
    'property float y',
    'property float z',
    'end_header',
  ].join('\n');
  const points = parsePointText(minimalPly, 'scan.ply');
  assert.deepEqual(points, []);
  assert.equal(parsePointText('x,y,z\n1,2,3').length, 1);
});
