import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DIRECTIONS,
  add,
  cellsWithinRadius,
  corners,
  equals,
  fromPixel,
  fromKey,
  hexDistance,
  key,
  neighbors,
  normalizeDir,
  parseCell,
  rotateAround,
  rotateAxial,
  rotateDir,
  rotatePoint,
  scale,
  sub,
  toPixel,
} from '../src/hex.js';

test('six 60-degree turns around the origin return to the starting cell', () => {
  const cells = cellsWithinRadius(4);
  for (const cellValue of cells) {
    let rotated = { ...cellValue };
    for (let i = 0; i < 6; i += 1) rotated = rotateAxial(rotated, 1);
    assert.deepEqual(rotated, cellValue);
  }
});

test('rotating around an arbitrary pivot is invertible', () => {
  const pivot = { q: 2, r: -1 };
  for (const cellValue of cellsWithinRadius(3)) {
    const forward = rotateAround(cellValue, pivot, 2);
    const back = rotateAround(forward, pivot, -2);
    assert.deepEqual(back, cellValue);
    assert.equal(hexDistance(forward, pivot), hexDistance(cellValue, pivot));
  }
});

test('direction indices rotate in lockstep with cell rotation', () => {
  const origin = { q: 0, r: 0 };
  for (let dir = 0; dir < 6; dir += 1) {
    for (let steps = 0; steps < 6; steps += 1) {
      const moved = rotateAxial(DIRECTIONS[dir], steps);
      const expected = DIRECTIONS[rotateDir(dir, steps)];
      assert.deepEqual(moved, { q: expected.q, r: expected.r });
      assert.equal(rotateDir(dir, 6), dir);
      assert.equal(rotateDir(dir, -1), rotateDir(dir, 5));
    }
    // Directions are unit steps.
    assert.equal(hexDistance(origin, DIRECTIONS[dir]), 1);
  }
});

test('the six directions are closed under negation and cover every neighbour', () => {
  const origin = { q: 0, r: 0 };
  const around = neighbors(origin);
  assert.equal(around.length, 6);
  for (let dir = 0; dir < 6; dir += 1) {
    const opposite = scale(DIRECTIONS[dir], -1);
    assert.ok(DIRECTIONS.some((direction) => equals(direction, opposite)));
  }
  assert.deepEqual(new Set(around.map(key)), new Set(DIRECTIONS.map((direction) => key(add(origin, direction)))));
});

test('pixel layout is six-fold symmetric and round-trips exactly', () => {
  const origin = { q: 1, r: 2 };
  for (let steps = 1; steps <= 6; steps += 1) {
    const rotated = rotateAxial(origin, steps);
    const expected = rotatePoint(toPixel(origin), { x: 0, y: 0 }, (steps * Math.PI) / 3);
    const actual = toPixel(rotated);
    assert.ok(Math.abs(actual.x - expected.x) < 1e-9, `x mismatch at step ${steps}`);
    assert.ok(Math.abs(actual.y - expected.y) < 1e-9, `y mismatch at step ${steps}`);
  }
  for (const cellValue of cellsWithinRadius(6)) {
    assert.deepEqual(fromPixel(toPixel(cellValue).x, toPixel(cellValue).y), cellValue);
  }
  // Distance from the centre is preserved by rotation in pixel space too.
  for (let steps = 1; steps <= 6; steps += 1) {
    const point = toPixel(rotateAxial(origin, steps));
    const expected = toPixel(origin);
    assert.ok(Math.abs(Math.hypot(point.x, point.y) - Math.hypot(expected.x, expected.y)) < 1e-9);
  }
});

test('hex corners form a regular pointy-top hexagon', () => {
  const points = corners({ q: 0, r: 0 }, 10);
  assert.equal(points.length, 6);
  for (const point of points) {
    const radius = Math.hypot(point.x, point.y);
    assert.ok(Math.abs(radius - 10) < 1e-9);
  }
  // Top vertex is directly above the centre for pointy-top orientation.
  assert.ok(Math.abs(points[0].x) < 1e-9);
  assert.ok(points[0].y < 0);
});

test('selection helpers normalize and parse coordinates', () => {
  assert.equal(normalizeDir(-1), 5);
  assert.equal(normalizeDir(7), 1);
  assert.deepEqual(parseCell([2, -3]), { q: 2, r: -3 });
  assert.deepEqual(parseCell({ q: 2, r: -3 }), { q: 2, r: -3 });
  assert.throws(() => parseCell([1.5, 0]), /integer/);
  assert.deepEqual(fromKey(key({ q: -4, r: 7 })), { q: -4, r: 7 });
  assert.deepEqual(sub({ q: 3, r: 2 }, { q: 1, r: 1 }), { q: 2, r: 1 });
  assert.throws(() => normalizeDir(0.5), /integer/);
});
