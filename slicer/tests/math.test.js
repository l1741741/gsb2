import test from 'node:test';
import assert from 'node:assert/strict';
import { cross, dot, normalize, planeFrame } from '../src/math.js';

function close(a, b, epsilon = 1e-12) {
  return Math.abs(a - b) <= epsilon;
}

test('default z-normal frame aligns u with world x and v with world y', () => {
  const frame = planeFrame([0, 0, 0], [0, 0, 1]);
  assert.deepEqual(frame.u.map((v) => Math.round(v)), [1, 0, 0]);
  assert.deepEqual(frame.v.map((v) => Math.round(v)), [0, 1, 0]);
  assert.deepEqual(frame.normal.map((v) => Math.round(v)), [0, 0, 1]);
});

test('every generated frame is orthonormal and right-handed (u x v = n)', () => {
  const normals = [
    [0, 0, 1], [1, 0, 0], [0, 1, 0],
    [0.3, -0.4, 1], [-2, 1.5, 0.7], [1, 1, 1],
  ];
  for (const normal of normals) {
    const frame = planeFrame([1, -2, 3], normal);
    assert.ok(close(dot(frame.u, frame.v), 0), 'u and v must be orthogonal');
    assert.ok(close(dot(frame.u, frame.normal), 0), 'u and n must be orthogonal');
    assert.ok(close(dot(frame.v, frame.normal), 0), 'v and n must be orthogonal');
    for (const axis of [frame.u, frame.v, frame.normal]) {
      assert.ok(close(dot(axis, axis), 1), 'frame axes must be unit length');
    }
    const handed = cross(frame.u, frame.v);
    for (let i = 0; i < 3; i += 1) {
      assert.ok(close(handed[i], frame.normal[i]), 'u x v must equal n');
    }
  }
});

test('a direction hint pins u to its projection onto the plane', () => {
  const frame = planeFrame([0, 0, 0], [0, 0, 1], [1, 0, 0]);
  assert.deepEqual(frame.u.map((v) => Math.round(v)), [1, 0, 0]);

  // A hint parallel to the normal projects to zero and falls back safely.
  const fallback = planeFrame([0, 0, 0], [0, 0, 1], [0, 0, 1]);
  assert.ok(close(dot(fallback.u, fallback.normal), 0));
  assert.ok(close(dot(fallback.u, fallback.u), 1));
});

test('normalizing a zero vector throws and normalize preserves direction', () => {
  assert.throws(() => normalize([0, 0, 0]), /zero-length/);
  assert.deepEqual(normalize([0, 0, 2]).map((v) => Math.round(v)), [0, 0, 1]);
});
