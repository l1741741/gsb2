import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  dedupeConsecutive,
  densifySpline,
  buildRibbonOutline,
  buildSegmentQuads,
  tracePolygon,
  traceQuad,
  segmentIntersection,
} from '../dist/geometry.js';

test('dedupeConsecutive 合并重合点并平均宽度', () => {
  const out = dedupeConsecutive([
    { x: 1, y: 1, w: 4 },
    { x: 1, y: 1, w: 6 },
    { x: 2, y: 1, w: 8 },
    { x: 2, y: 1, w: 8 },
  ]);
  assert.equal(out.length, 2);
  assert.equal(out[0].w, 5);
  assert.equal(out[1].w, 8);
});

test('水平等宽 Ribbon 轮廓上下边缘恰为 ±w/2，端帽外扩', () => {
  const controls = [
    { x: 100, y: 300, w: 10 },
    { x: 700, y: 300, w: 10 },
  ];
  const dense = densifySpline(controls, { spacing: 1 });
  assert.ok(dense.length > 10);
  for (const p of dense) assert.ok(Math.abs(p.y - 300) < 1e-6);
  const outline = buildRibbonOutline(dense);
  let maxY = -Infinity;
  let minY = Infinity;
  let minX = Infinity;
  let maxX = -Infinity;
  for (const p of outline) {
    maxY = Math.max(maxY, p.y);
    minY = Math.min(minY, p.y);
    minX = Math.min(minX, p.x);
    maxX = Math.max(maxX, p.x);
  }
  assert.ok(Math.abs(maxY - 305) < 0.01, `上边缘 ${maxY}`);
  assert.ok(Math.abs(minY - 295) < 0.01, `下边缘 ${minY}`);
  // 圆端帽半径 5，端点中心 x=100/700
  assert.ok(Math.abs(minX - 95) < 0.01, `左端 ${minX}`);
  assert.ok(Math.abs(maxX - 705) < 0.01, `右端 ${maxX}`);
});

test('单点控制生成圆形斑', () => {
  const outline = buildRibbonOutline([{ x: 50, y: 60, w: 8 }]);
  assert.ok(outline.length >= 20);
  for (const p of outline) {
    const d = Math.hypot(p.x - 50, p.y - 60);
    assert.ok(Math.abs(d - 4) < 0.01, `点斑半径 ${d}`);
  }
});

test('变宽曲线密化后宽度在端点之间且有限', () => {
  const dense = densifySpline([
    { x: 0, y: 0, w: 2 },
    { x: 100, y: 0, w: 12 },
    { x: 100, y: 100, w: 4 },
  ]);
  assert.ok(dense.length > 20);
  for (const p of dense) {
    assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.w));
    assert.ok(p.w >= 1.99 && p.w <= 12.01);
  }
});

test('buildSegmentQuads 每段一个四边形且顶点有限', () => {
  const quads = buildSegmentQuads([
    { x: 0, y: 0, w: 10 },
    { x: 100, y: 20, w: 6 },
    { x: 200, y: 0, w: 10 },
  ]);
  assert.equal(quads.length, 2);
  for (const q of quads) {
    for (const v of [q.a, q.b, q.c, q.d]) {
      assert.ok(Number.isFinite(v.x) && Number.isFinite(v.y));
    }
  }
});

test('tracePolygon / traceQuad 调用顺序符合路径契约', () => {
  const calls = [];
  const sink = {
    moveTo: (x, y) => calls.push(['moveTo', x, y]),
    lineTo: (x, y) => calls.push(['lineTo', x, y]),
    closePath: () => calls.push(['closePath']),
  };
  tracePolygon(sink, [
    { x: 1, y: 2 },
    { x: 3, y: 4 },
  ]);
  assert.deepEqual(calls[0], ['moveTo', 1, 2]);
  assert.equal(calls.at(-1)[0], 'closePath');
  calls.length = 0;
  traceQuad(sink, {
    a: { x: 0, y: 0 },
    b: { x: 1, y: 0 },
    c: { x: 1, y: 1 },
    d: { x: 0, y: 1 },
  });
  assert.equal(calls.length, 5); // moveTo + 3 lineTo + closePath
});

test('segmentIntersection 正确求交并排除不相交', () => {
  const hit = segmentIntersection(
    { x: 0, y: 0 },
    { x: 100, y: 100 },
    { x: 0, y: 100 },
    { x: 100, y: 0 },
  );
  assert.ok(hit);
  assert.ok(Math.abs(hit.x - 50) < 1e-9 && Math.abs(hit.y - 50) < 1e-9);
  const miss = segmentIntersection(
    { x: 0, y: 0 },
    { x: 10, y: 0 },
    { x: 20, y: 0 },
    { x: 30, y: 0 },
  );
  assert.equal(miss, null);
});
