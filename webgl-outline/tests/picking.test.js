import test from 'node:test';
import assert from 'node:assert/strict';
import { rayTriangle, raycastPart, pickPart } from '../src/picking.js';
import { buildBox } from '../src/geometry.js';
import { OrbitCamera } from '../src/camera.js';
import { mat4Translate, vec3Normalize as normalize } from '../src/math.js';

test('ray hits a front-facing triangle and misses a back-facing miss', () => {
  const a = [-1, -1, 0];
  const b = [1, -1, 0];
  const c = [0, 1, 0];
  const hit = rayTriangle([0, 0, 5], [0, 0, -1], a, b, c);
  assert.ok(Number.isFinite(hit));
  assert.ok(hit > 0);
  const miss = rayTriangle([0, 0, 5], [1, 1, 0], a, b, c);
  assert.equal(miss, Infinity);
});

test('ray returns Infinity when the triangle is behind the origin', () => {
  const t = rayTriangle([0, 0, -5], [0, 0, -1], [-1, -1, 0], [1, -1, 0], [0, 1, 0]);
  assert.equal(t, Infinity);
});

test('picking distinguishes two same-colored boxes at different depths', () => {
  const mesh = buildBox(1, 1, 1);
  const near = { id: 0, label: 'near', mesh, color: '#7d8a99', model: mat4Translate(0, 0, 0) };
  // The far box is wide enough that a ray slipping past the small near box
  // still lands inside its front face.
  const farMesh = buildBox(4, 4, 1);
  const far = { id: 1, label: 'far', mesh: farMesh, color: '#7d8a99', model: mat4Translate(0, 0, -3) };

  const camera = new OrbitCamera();
  camera.reset({ eye: [0, 0, 5], center: [0, 0, 0] });
  const ray = camera.rayForNdc(0, 0, 1);
  assert.equal(pickPart(ray, [near, far]), 0);

  const sideRay = { origin: [0, 0, 5], direction: normalize([1.5, 0, -10]) };
  const farHit = raycastPart(sideRay, far);
  const nearMiss = raycastPart(sideRay, near);
  assert.ok(Number.isFinite(farHit));
  assert.equal(nearMiss, Infinity);
});

test('pickPart returns null when every part is missed', () => {
  const part = { id: 0, mesh: buildBox(1, 1, 1), model: mat4Translate(5, 5, 5) };
  const camera = new OrbitCamera();
  camera.reset({ eye: [0, 0, 5], center: [0, 0, 0] });
  assert.equal(pickPart(camera.rayForNdc(0, 0, 1), [part]), null);
});
