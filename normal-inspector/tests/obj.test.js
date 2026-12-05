import test from 'node:test';
import assert from 'node:assert/strict';
import { parseOBJ } from '../src/obj.js';

test('parses v/vt/vn and triangulates polygons, tracking source face numbers', () => {
  const mesh = parseOBJ(`
v 0 0 0
v 1 0 0
v 1 1 0
v 0 1 0
vt 0 0
vt 1 0
vt 1 1
vt 0 1
vn 0 0 1
f 1/1/1 2/2/1 3/3/1 4/4/1
f 1/1/1 3/3/1 4/4/1
`);
  assert.equal(mesh.positions.length, 4);
  assert.equal(mesh.uvs.length, 4);
  assert.equal(mesh.faces.length, 3); // quad fans into 2 + 1 triangle
  assert.deepEqual(mesh.faces[0].corners[0], { p: 0, t: 0, n: 0 });
  assert.equal(mesh.faces[0].sourceFace, 1);
  assert.equal(mesh.faces[1].sourceFace, 1);
  assert.equal(mesh.faces[2].sourceFace, 2);
});

test('resolves negative (relative) indices', () => {
  const mesh = parseOBJ(`
v 0 0 0
v 1 0 0
v 0 1 0
vt 0 0
vt 1 0
vt 0 1
vn 0 0 1
f -3/-3/-1 -2/-2/-1 -1/-1/-1
`);
  assert.deepEqual(mesh.faces[0].corners.map((c) => c.p), [0, 1, 2]);
  assert.deepEqual(mesh.faces[0].corners.map((c) => c.t), [0, 1, 2]);
});

test('keeps out-of-range indices for the validator instead of clamping', () => {
  const mesh = parseOBJ(`
v 0 0 0
v 1 0 0
v 0 1 0
f 1 2 9999
`);
  assert.equal(mesh.faces[0].corners[2].p, 9998);
});

test('marks missing vt/vn as -1', () => {
  const mesh = parseOBJ(`
v 0 0 0
v 1 0 0
v 0 1 0
f 1// 2// 3//
`);
  assert.equal(mesh.faces[0].corners[0].t, -1);
  assert.equal(mesh.faces[0].corners[0].n, -1);
});
