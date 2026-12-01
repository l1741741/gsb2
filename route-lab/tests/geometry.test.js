import test from 'node:test';
import assert from 'node:assert/strict';
import {
  segmentIntersection, pointSegmentInfo, findSharedRuns,
  pairMinimumDistance, polylineMetrics, pointAtLength, pathFromPoints,
} from '../src/geometry.js';

const R = (id, points) => ({ id, points });

test('segmentIntersection 识别规范十字交叉', () => {
  const hit = segmentIntersection([0, 5], [10, 5], [5, 0], [5, 10]);
  assert.equal(hit.type, 'cross');
  assert.ok(Math.abs(hit.point[0] - 5) < 1e-9);
  assert.ok(Math.abs(hit.point[1] - 5) < 1e-9);
});

test('segmentIntersection 识别端点相接为 touch', () => {
  const hit = segmentIntersection([0, 0], [10, 0], [10, 0], [10, 8]);
  assert.equal(hit.type, 'touch');
  assert.deepEqual(hit.point, [10, 0]);
});

test('segmentIntersection 识别共线重叠并给出长度', () => {
  const hit = segmentIntersection([0, 0], [10, 0], [4, 0], [8, 0]);
  assert.equal(hit.type, 'overlap');
  assert.ok(Math.abs(hit.length - 4) < 1e-9);
  assert.deepEqual(hit.start, [4, 0]);
  assert.deepEqual(hit.end, [8, 0]);
});

test('segmentIntersection 平行不共线返回 none', () => {
  assert.equal(segmentIntersection([0, 0], [10, 0], [0, 5], [10, 5]).type, 'none');
  assert.equal(segmentIntersection([0, 0], [10, 0], [10, 0], [10, 8]).type, 'touch');
  assert.equal(segmentIntersection([0, 0], [10, 0], [20, 0], [30, 0]).type, 'none');
});

test('pointSegmentInfo 给出夹紧参数与最近点', () => {
  const info = pointSegmentInfo([5, 3], [0, 0], [10, 0]);
  assert.ok(Math.abs(info.distance - 3) < 1e-9);
  assert.ok(Math.abs(info.t - 0.5) < 1e-9);
  assert.deepEqual(info.point, [5, 0]);
  const beyond = pointSegmentInfo([12, 0], [0, 0], [10, 0]);
  assert.equal(beyond.t, 1);
  assert.deepEqual(beyond.point, [10, 0]);
});

test('findSharedRuns 合并带冗余顶点的共线共享段', () => {
  const A = R('A', [[0, 0], [50, 0], [100, 0], [100, 50]]);
  const B = R('B', [[0, 0], [100, 0], [100, -50]]);
  const runs = findSharedRuns(A, B, { minLength: 20 });
  assert.equal(runs.length, 1);
  assert.ok(Math.abs(runs[0].length - 100) < 1e-6);
  assert.deepEqual(runs[0].start, [0, 0]);
  assert.deepEqual(runs[0].end, [100, 0]);
  assert.equal(runs[0].aId, 'A');
  assert.equal(runs[0].bId, 'B');
});

test('findSharedRuns 过滤短于阈值的共线接触', () => {
  const A = R('A', [[0, 0], [100, 0]]);
  const B = R('B', [[46, 0], [54, 0]]);
  assert.equal(findSharedRuns(A, B, { minLength: 20 }).length, 0);
  const runs = findSharedRuns(A, B, { minLength: 5 });
  assert.equal(runs.length, 1);
  assert.ok(Math.abs(runs[0].length - 8) < 1e-6);
});

test('findSharedRuns 识别反向共行', () => {
  const A = R('A', [[0, 0], [100, 0]]);
  const B = R('B', [[100, 0], [0, 0]]);
  const runs = findSharedRuns(A, B);
  assert.equal(runs.length, 1);
  assert.ok(runs[0].length > 99);
});

test('pairMinimumDistance 测得两条平行近线间距', () => {
  const A = R('A', [[80, 300], [820, 300]]);
  const B = R('B', [[80, 305], [820, 305]]);
  const min = pairMinimumDistance(A, B);
  assert.ok(Math.abs(min.distance - 5) < 1e-9);
  assert.ok(min.pa && min.pb);
});

test('pairMinimumDistance 相交折线距离为 0', () => {
  const A = R('A', [[0, 5], [10, 5]]);
  const B = R('B', [[5, 0], [5, 10]]);
  assert.equal(pairMinimumDistance(A, B).distance, 0);
});

test('弧长度量与按弧长取点一致', () => {
  const pts = [[0, 0], [3, 0], [3, 4]];
  const m = polylineMetrics(pts);
  assert.equal(m.total, 7);
  assert.deepEqual(pointAtLength(pts, m, 3), [3, 0]);
  assert.deepEqual(pointAtLength(pts, m, 5), [3, 2]);
  assert.match(pathFromPoints(pts), /^M 0 0 L 3 0 L 3 4$/);
});
