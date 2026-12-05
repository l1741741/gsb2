import test from 'node:test';
import assert from 'node:assert/strict';
import { parseOBJ } from '../src/obj.js';
import { validateMesh } from '../src/validate.js';

function meshWithExtraFace(extraLines) {
  return parseOBJ(`
v 0 0 0
v 1 0 0
v 0 1 0
vt 0 0
vt 1 0
vt 0 1
vn 0 0 1
f 1/1/1 2/2/1 3/3/1
${extraLines}
`);
}

test('clean mesh reports ok', () => {
  const report = validateMesh(meshWithExtraFace(''));
  assert.equal(report.ok, true);
  assert.equal(report.badFaces.length, 0);
});

test('flags UV collapsed to a line with the original face number', () => {
  const mesh = meshWithExtraFace(`
v 0 2 0
v 1 2 0
v 0.5 3 0
vt 0.2 0.2
vt 0.4 0.4
vt 0.6 0.6
f 4/4/1 5/5/1 6/6/1
`);
  const report = validateMesh(mesh);
  assert.equal(report.ok, false);
  assert.equal(report.badFaces.length, 1);
  const bad = report.badFaces[0];
  assert.equal(bad.sourceFace, 2); // second f-line in the file
  assert.equal(bad.face, 1); // second triangle
  assert.ok(bad.errors.some((e) => e.type === 'uv-degenerate'));
});

test('flags out-of-range vertex indices and skips further checks on that face', () => {
  const mesh = meshWithExtraFace('f 1/1/1 2/2/1 9999/3/1');
  const report = validateMesh(mesh);
  assert.equal(report.badFaces.length, 1);
  const bad = report.badFaces[0];
  assert.equal(bad.sourceFace, 2);
  assert.ok(bad.errors.some((e) => e.type === 'index-out-of-range' && e.element === 'v'));
});

test('flags zero-length and missing normals', () => {
  const mesh = meshWithExtraFace(`
vn 0 0 0
v 0 2 0
v 1 2 0
v 0.5 3 0
f 4/1/2 5/2/2 6/3/2
f 4/1/1 5/2/1 6/3/1
`);
  // Second extra face reuses vn 1 (valid) but we drop normals by another route:
  const report = validateMesh(mesh);
  const zeroNormalFace = report.badFaces.find((b) => b.sourceFace === 2);
  assert.ok(zeroNormalFace.errors.some((e) => e.type === 'normal-invalid'));

  const noNormal = parseOBJ(`
v 0 0 0
v 1 0 0
v 0 1 0
vt 0 0
vt 1 0
vt 0 1
f 1/1 2/2 3/3
`);
  const report2 = validateMesh(noNormal);
  assert.ok(report2.badFaces[0].errors.some((e) => e.type === 'normal-missing'));
});

test('good faces next to bad faces are not flagged', () => {
  const mesh = meshWithExtraFace(`
v 0 2 0
v 1 2 0
v 0.5 3 0
vt 0.2 0.2
vt 0.4 0.4
vt 0.6 0.6
f 4/4/1 5/5/1 6/6/1
f 1/1/1 2/2/1 3/3/1
`);
  const report = validateMesh(mesh);
  assert.equal(report.badFaces.length, 1);
  assert.equal(report.badFaces[0].sourceFace, 2);
  assert.equal(report.faceCount, 3);
});
