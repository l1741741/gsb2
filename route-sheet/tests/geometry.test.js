import test from 'node:test';
import assert from 'node:assert/strict';
import {
  segmentIntersection,
  analyzeNetwork,
  offsetPolyline,
  pointAtDistance,
  polylineLength,
  distance,
} from '../src/geometry.js';

const P = (x, y) => ({ x, y });

test('crossing segments return a point with parameters inside both segments', () => {
  const hit = segmentIntersection(P(0, 0), P(10, 10), P(0, 10), P(10, 0));
  assert.equal(hit.type, 'point');
  assert.deepEqual(hit.point, P(5, 5));
  assert.equal(hit.t, 0.5);
  assert.equal(hit.u, 0.5);
});

test('disjoint segments return none', () => {
  assert.equal(segmentIntersection(P(0, 0), P(1, 1), P(5, 5), P(6, 6)).type, 'none');
});

test('collinear overlapping segments return an overlap interval, not a point', () => {
  const hit = segmentIntersection(P(0, 0), P(10, 0), P(4, 0), P(14, 0));
  assert.equal(hit.type, 'collinear');
  assert.equal(hit.t0, 0.4);
  assert.equal(hit.t1, 1);
});

test('near-parallel long segments do not produce a false out-of-range intersection', () => {
  // Regression: a t parameter of 1.055 used to be accepted as a point hit.
  const hit = segmentIntersection(P(140, 160), P(320, 160), P(140, 220), P(330, 160));
  assert.equal(hit.type, 'none');
});

test('analyzeNetwork separates a shared corridor from a single point crossing', () => {
  const routes = [
    { id: 'A', points: [P(0, 10), P(100, 10), P(150, 10)] },
    { id: 'B', points: [P(0, 10), P(100, 10), P(150, 60)] },
    { id: 'C', points: [P(50, 0), P(50, 80)] },
  ];
  const net = analyzeNetwork(routes, 0.75);

  assert.equal(net.corridors.length, 1);
  const corridor = net.corridors[0];
  assert.deepEqual(corridor.routeIds, ['A', 'B']);
  assert.ok(Math.abs(corridor.length - 100) < 1e-6);
  assert.equal(corridor.laneCount, 2);

  // C crosses both A and B at one shared junction (50,10).
  const junction = net.pointIntersections.find((hit) => distance(hit.point, P(50, 10)) < 0.1);
  assert.ok(junction, 'expected a point intersection at (50,10)');
  assert.deepEqual(junction.routeIds.sort(), ['A', 'B', 'C']);

  // A/B split point (100,10) is also a junction between the corridor members.
  assert.ok(net.pointIntersections.some((hit) => distance(hit.point, P(100, 10)) < 0.1));
});

test('corridor pieces get distinct parallel lanes while free pieces stay centered', () => {
  const routes = [
    { id: 'A', points: [P(0, 0), P(100, 0)] },
    { id: 'B', points: [P(0, 0), P(100, 0)] },
  ];
  const net = analyzeNetwork(routes, 0.75);
  const pieceA = net.pieces.find((piece) => piece.routeId === 'A');
  const pieceB = net.pieces.find((piece) => piece.routeId === 'B');
  assert.notEqual(pieceA.lane, pieceB.lane);

  const offsetA = offsetPolyline(pieceA.points, (pieceA.lane - 0.5) * 8);
  const offsetB = offsetPolyline(pieceB.points, (pieceB.lane - 0.5) * 8);
  // The two lane centerlines are separated by the configured lane spacing.
  assert.ok(Math.abs(offsetA[0].y - offsetB[0].y) > 7);
});

test('routes that only touch at a near endpoint are junctions, not near-parallel', () => {
  const routes = [
    { id: 'A', points: [P(0, 0), P(100, 0)] },
    { id: 'B', points: [P(20, 40), P(100, 0.5)] },
  ];
  const net = analyzeNetwork(routes, 0.75);
  // B ends within tolerance of A's endpoint; this must be a point, never a
  // zero-distance near-parallel pair.
  assert.equal(net.nearPairs.some((pair) => pair.distance === 0), false);
  assert.ok(net.pointIntersections.length >= 1 || net.nearPairs.length === 1);
});

test('genuinely near-parallel distinct routes keep a positive reported gap', () => {
  const routes = [
    { id: 'A', points: [P(0, 0), P(100, 0)] },
    { id: 'B', points: [P(0, 4), P(100, 4)] },
  ];
  const net = analyzeNetwork(routes, 0.75);
  assert.equal(net.corridors.length, 0);
  assert.equal(net.pointIntersections.length, 0);
  assert.equal(net.nearPairs.length, 1);
  assert.ok(Math.abs(net.nearPairs[0].distance - 4) < 0.01);
});

test('pointAtDistance interpolates position and tangent along a polyline', () => {
  const points = [P(0, 0), P(10, 0), P(10, 10)];
  assert.equal(polylineLength(points), 20);
  const mid = pointAtDistance(points, 5);
  assert.deepEqual(mid.point, P(5, 0));
  assert.deepEqual(mid.tangent, P(1, 0));
  const onSecond = pointAtDistance(points, 15);
  assert.deepEqual(onSecond.point, P(10, 5));
});

test('offsetPolyline moves a straight line perpendicular by the requested amount', () => {
  const offset = offsetPolyline([P(0, 0), P(10, 0)], 6);
  assert.ok(Math.abs(offset[0].y - 6) < 1e-9);
  assert.ok(Math.abs(offset[1].y - 6) < 1e-9);
});

test('three fully overlapping routes form one three-lane corridor', () => {
  const routes = ['A', 'B', 'C'].map((id) => ({ id, points: [P(0, 0), P(80, 0)] }));
  const net = analyzeNetwork(routes, 0.75);
  assert.equal(net.corridors.length, 1);
  assert.equal(net.corridors[0].laneCount, 3);
  const lanes = new Set(net.corridors[0].lanes.values());
  assert.equal(lanes.size, 3);
});
