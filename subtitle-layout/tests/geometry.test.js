import test from 'node:test';
import assert from 'node:assert/strict';
import { containsRect, inflate, intersects, validateRect } from '../src/geometry.js';

test('矩形是半开集合：仅边界接触不算相交', () => {
  const a = { x: 0, y: 0, width: 100, height: 100 };
  const touching = { x: 100, y: 0, width: 50, height: 100 };
  const overlapping = { x: 99, y: 0, width: 50, height: 100 };
  assert.equal(intersects(a, touching), false);
  assert.equal(intersects(a, overlapping), true);
});

test('外扩 gap 后可检出间距不足', () => {
  const a = { x: 0, y: 0, width: 10, height: 10 };
  const near = { x: 20, y: 0, width: 10, height: 10 };
  assert.equal(intersects(a, near), false);
  assert.equal(intersects(inflate(a, 11), near), true);
});

test('containsRect 判定安全区包含关系', () => {
  const safe = { x: 10, y: 10, width: 100, height: 100 };
  assert.equal(containsRect(safe, { x: 10, y: 10, width: 100, height: 100 }), true);
  assert.equal(containsRect(safe, { x: 11, y: 11, width: 5, height: 5 }), true);
  assert.equal(containsRect(safe, { x: 0, y: 0, width: 5, height: 5 }), false);
});

test('validateRect 拒绝非整数坐标与负宽高', () => {
  assert.throws(() => validateRect({ x: 1.5, y: 0, width: 1, height: 1 }), /整数/);
  assert.throws(() => validateRect({ x: 0, y: 0, width: -1, height: 1 }), /宽高/);
});
