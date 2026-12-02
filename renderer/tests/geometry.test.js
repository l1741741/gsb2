import { test } from 'node:test';
import assert from 'assert/strict';

import {
  vec, add, sub, cross, dot, length, normalize,
  planeBasis, planeFromAngles, planeCoordinates, signedDistance,
  centroid, worldBounds, planeBounds,
} from '../src/geometry.js';

test('vector helpers', () => {
  assert.deepEqual(add({ x: 1, y: 2, z: 3 }, { x: -1, y: 0, z: 2 }), { x: 0, y: 2, z: 5 });
  assert.deepEqual(sub({ x: 1, y: 2, z: 3 }, { x: 0, y: 1, z: 1 }), { x: 1, y: 1, z: 2 });
  assert.equal(dot({ x: 1, y: 0, z: 0 }, { x: 0, y: 1, z: 0 }), 0);
  assert.deepEqual(cross({ x: 1, y: 0, z: 0 }, { x: 0, y: 1, z: 0 }), { x: 0, y: 0, z: 1 });
  assert.ok(Math.abs(length({ x: 3, y: 4, z: 0 }) - 5) < 1e-12);
  assert.deepEqual(normalize({ x: 0, y: 0, z: 7 }), { x: 0, y: 0, z: 1 });
  assert.throws(() => normalize({ x: 0, y: 0, z: 0 }), /zero vector/);
});

test('basis is orthonormal and right-handed for arbitrary normals', () => {
  const normals = [
    { x: 0, y: 0, z: 1 },
    { x: 0, y: 0, z: -1 },
    { x: 1, y: 0, z: 0 },
    { x: 0, y: 1, z: 0 },
    { x: 0.26, y: 0.31, z: 0.91 },
    { x: -0.7, y: 0.1, z: 0.12 },
  ];
  for (const n of normals) {
    const basis = planeBasis(n);
    const nn = normalize(n);
    assert.ok(Math.abs(length(basis.u) - 1) < 1e-12);
    assert.ok(Math.abs(length(basis.v) - 1) < 1e-12);
    const uv = cross(basis.u, basis.v);
    assert.ok(Math.abs(dot(uv, nn) - 1) < 1e-12, 'u x v = n');
    assert.ok(Math.abs(dot(basis.u, nn)) < 1e-12);
    assert.ok(Math.abs(dot(basis.v, nn)) < 1e-12);
  }
});

test('basis is deterministic: identical normals give identical frames', () => {
  const a = planeBasis({ x: 0.1, y: 0.2, z: 0.3 });
  const b = planeBasis({ x: 10, y: 20, z: 30 });
  assert.deepEqual(a, b);
});

test('planeFromAngles produces a unit normal at the requested orientation', () => {
  const plane = planeFromAngles(vec(1, 2, 3), 90, 0);
  assert.deepEqual(plane.origin, { x: 1, y: 2, z: 3 });
  assert.ok(Math.abs(plane.normal.x) < 1e-12);
  assert.ok(Math.abs(plane.normal.y - 1) < 1e-12);
  assert.ok(Math.abs(plane.normal.z) < 1e-12);
  const vertical = planeFromAngles(vec(0, 0, 0), 0, 90);
  assert.ok(Math.abs(vertical.normal.z - 1) < 1e-12);
  assert.throws(() => planeFromAngles(vec(0, 0, 0), 0, 120), /elevation/);
});

test('planeCoordinates and signedDistance agree', () => {
  const plane = planeFromAngles(vec(0, 0, 0), 0, 90);
  const basis = planeBasis(plane.normal);
  const point = { x: 3, y: 4, z: 5 };
  const coords = planeCoordinates(point, plane, basis);
  assert.equal(coords.d, 5);
  assert.equal(signedDistance(point, plane), 5);
  // World Z reference with a vertical normal: u runs along world X.
  assert.ok(Math.abs(coords.u - 3) < 1e-12);
  assert.ok(Math.abs(coords.v - -4) < 1e-12 || Math.abs(coords.v - 4) < 1e-12);
});

test('planeBounds is order independent', () => {
  const points = [
    { x: 1, y: 2, z: 3 },
    { x: -4, y: 5, z: 0 },
    { x: 0, y: -7, z: 8 },
  ];
  const plane = planeFromAngles(vec(0, 0, 0), 45, 30);
  const a = planeBounds(points, plane);
  const b = planeBounds([...points].reverse(), plane);
  assert.deepEqual(a, b);
});

test('centroid and worldBounds', () => {
  const points = [
    { x: 0, y: 0, z: 0 },
    { x: 2, y: 4, z: 6 },
  ];
  assert.deepEqual(centroid(points), { x: 1, y: 2, z: 3 });
  assert.deepEqual(worldBounds(points), { min: { x: 0, y: 0, z: 0 }, max: { x: 2, y: 4, z: 6 } });
  assert.equal(worldBounds([]), null);
});
