import test from 'node:test';
import assert from 'node:assert/strict';
import {
  resamplePolyline, polylineLength, distancePointToSegment,
  segmentIntersectionPoint, firstPolylineIntersection, polylinesIntersect,
  median, clamp,
} from '../src/geometry.js';

test('resamplePolyline 保持端点、点数与弧长均匀', () => {
  const points = [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 20, y: 0 }];
  const out = resamplePolyline(points, 5);
  assert.equal(out.length, 5);
  assert.deepEqual(out[0], { x: 0, y: 0 });
  assert.ok(Math.abs(out.at(-1).x - 20) < 1e-9);
  for (let i = 1; i < out.length; i++) {
    assert.ok(Math.abs((out[i].x - out[i - 1].x) - 5) < 1e-9);
  }
  assert.equal(polylineLength(points), 20);
});

test('resamplePolyline 处理重复点与单点输入', () => {
  const out = resamplePolyline([{ x: 3, y: 4 }, { x: 3, y: 4 }], 4);
  assert.equal(out.length, 4);
  assert.ok(out.every((p) => p.x === 3 && p.y === 4));
});

test('点到线段距离与交点计算正确', () => {
  assert.ok(Math.abs(distancePointToSegment(0, 5, 0, 0, 10, 0) - 5) < 1e-9);
  assert.ok(Math.abs(distancePointToSegment(11, 0, 0, 0, 10, 0) - 1) < 1e-9);
  const hit = segmentIntersectionPoint({ x: 0, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 10 }, { x: 10, y: 0 });
  assert.ok(hit);
  assert.ok(Math.abs(hit.x - 5) < 1e-9 && Math.abs(hit.y - 5) < 1e-9);
  assert.equal(segmentIntersectionPoint({ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 2, y: 0 }, { x: 3, y: 0 }), null);
});

test('折线相交检测返回第一个交点', () => {
  const a = [{ x: 0, y: 5 }, { x: 10, y: 5 }];
  const b = [{ x: 5, y: 0 }, { x: 5, y: 10 }];
  assert.ok(polylinesIntersect(a, b));
  const p = firstPolylineIntersection(a, b);
  assert.ok(Math.abs(p.x - 5) < 1e-9 && Math.abs(p.y - 5) < 1e-9);
  assert.equal(firstPolylineIntersection([{ x: 0, y: 0 }, { x: 1, y: 0 }], [{ x: 2, y: 1 }, { x: 3, y: 1 }]), null);
});

test('median 与 clamp 行为正确', () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([1, 2, 3, 4]), 2.5);
  assert.equal(clamp(5, 0, 1), 1);
  assert.equal(clamp(-1, 0, 1), 0);
});
