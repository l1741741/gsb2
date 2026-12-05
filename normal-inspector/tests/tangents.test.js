import test from 'node:test';
import assert from 'node:assert/strict';
import { parseOBJ } from '../src/obj.js';
import { computeTangentFrames, faceTangentSpace } from '../src/tangents.js';
import { perturbNormal } from '../src/shading.js';
import * as v from '../src/vec3.js';

const QUAD = `
v 0 0 0
v 1 0 0
v 1 1 0
v 0 1 0
vt 0 0
vt 1 0
vt 1 1
vt 0 1
vn 0 0 1
f 1/1/1 2/2/1 3/3/1
f 1/1/1 3/3/1 4/4/1
`;

test('axis-aligned UVs give T=+X, B=+Y, w=+1', () => {
  const mesh = parseOBJ(QUAD);
  const { cornerFrames } = computeTangentFrames(mesh);
  const frame = cornerFrames[0][0];
  assert.ok(v.almostEqual(frame.T, [1, 0, 0], 1e-6));
  assert.ok(v.almostEqual(frame.B, [0, 1, 0], 1e-6));
  assert.ok(v.almostEqual(frame.N, [0, 0, 1], 1e-6));
  assert.equal(frame.w, 1);
});

test('mirrored UVs flip handedness but keep the world-space bitangent', () => {
  const mesh = parseOBJ(`
v 0 0 0
v 1 0 0
v 0 1 0
vt 1 0
vt 0 0
vt 1 1
vn 0 0 1
f 1/1/1 2/2/1 3/3/1
`);
  const { cornerFrames, faceSpaces } = computeTangentFrames(mesh);
  assert.equal(faceSpaces[0].handedness, -1);
  const frame = cornerFrames[0][0];
  // u decreases along +X, so T points to -X ...
  assert.ok(v.almostEqual(frame.T, [-1, 0, 0], 1e-6));
  // ... and with w = -1 the world bitangent stays +Y instead of flipping.
  assert.equal(frame.w, -1);
  assert.ok(v.almostEqual(frame.B, [0, 1, 0], 1e-6));
});

test('shared vertex with two mirror islands keeps two separate tangent spaces', () => {
  // Two triangles share the seam vertices (0,0,0) and (0,1,0) with the same
  // UV coordinates, but the right island mirrors the UVs. Both must keep
  // their own frame.
  const mesh = parseOBJ(`
v 0 0 0
v -1 0 0
v 0 1 0
v 1 0 0
vt 1 0
vt 0 0
vt 1 1
vt 0 0
vn 0 0 1
f 2/2/1 1/1/1 3/3/1
f 1/1/1 4/4/1 3/3/1
`);
  const { cornerFrames, faceSpaces } = computeTangentFrames(mesh);
  assert.equal(faceSpaces[0].handedness, 1);
  assert.equal(faceSpaces[1].handedness, -1);
  const left = cornerFrames[0][1]; // frame of the shared seam vertex, left island
  const right = cornerFrames[1][0]; // same spatial vertex, right island
  // Same spatial vertex, same UV coordinate, opposite tangents ...
  assert.ok(v.almostEqual(left.T, [1, 0, 0], 1e-6));
  assert.ok(v.almostEqual(right.T, [-1, 0, 0], 1e-6));
  // ... and each side keeps its own bitangent (both +Y in world space).
  assert.ok(v.almostEqual(left.B, [0, 1, 0], 1e-6));
  assert.ok(v.almostEqual(right.B, [0, 1, 0], 1e-6));
  assert.equal(left.w, 1);
  assert.equal(right.w, -1);
});

test('flat tangent-space normal reproduces the vertex normal exactly', () => {
  const mesh = parseOBJ(QUAD);
  const { cornerFrames } = computeTangentFrames(mesh);
  for (const faceFrames of cornerFrames) {
    for (const frame of faceFrames) {
      const n = perturbNormal(frame, [0, 0, 1]); // flat map (128,128,255)
      assert.ok(v.almostEqual(n, frame.N, 1e-6));
    }
  }
});

test('degenerate UV faces get no frame; neighbours still do', () => {
  const mesh = parseOBJ(`
v 0 0 0
v 1 0 0
v 0 1 0
v 0 2 0
v 1 2 0
v 0.5 3 0
vt 0 0
vt 1 0
vt 0 1
vt 0.2 0.2
vt 0.4 0.4
vt 0.6 0.6
vn 0 0 1
f 1/1/1 2/2/1 3/3/1
f 4/4/1 5/5/1 6/6/1
`);
  const { cornerFrames, faceSpaces } = computeTangentFrames(mesh);
  assert.notEqual(cornerFrames[0], null);
  assert.equal(cornerFrames[1], null);
  assert.equal(faceTangentSpace(mesh, mesh.faces[1]), null);
});
