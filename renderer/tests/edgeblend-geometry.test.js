import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateQuadShape,
  quadArea,
  pointInConvexQuad,
  intersectionArea,
  unionArea,
  quadSelfIntersects,
  quadIsConvex,
  createBlendField,
  pointDistance,
} from '../src/edgeblend/geometry.js';

function quadrilateral(x, y, w, h) {
  return [
    { x, y },
    { x: x + w, y },
    { x: x + w, y: y + h },
    { x, y: y + h },
  ];
}

const rectA = quadrilateral(0, 0, 1000, 600);
const rectB = quadrilateral(400, 0, 1000, 600); // 600 mm overlap band

test('area and convex containment', () => {
  assert.equal(quadArea(rectA), 600000);
  assert.ok(pointInConvexQuad({ x: 500, y: 300 }, rectA));
  assert.ok(pointInConvexQuad({ x: 401, y: 300 }, rectB));
  assert.ok(!pointInConvexQuad({ x: 1001, y: 300 }, rectA));
});

test('overlap and union area of two partly overlapping quads', () => {
  assert.equal(intersectionArea(rectA, rectB), 600 * 600);
  assert.equal(unionArea(rectA, rectB), 1400 * 600);
});

test('detects crossing, tiny area and pinched corners', () => {
  const crossed = [
    { x: 0, y: 0 },
    { x: 100, y: 100 },
    { x: 100, y: 0 },
    { x: 0, y: 100 },
  ];
  assert.ok(quadSelfIntersects(crossed));
  assert.ok(!quadIsConvex(crossed));
  assert.equal(validateQuadShape(crossed).code, 'self-intersecting');

  assert.equal(validateQuadShape(quadrilateral(0, 0, 10, 10)).code, 'corners-too-close');
  // 40 mm edges clear the corner-gap rule but yield too small an area for a
  // projector footprint.
  assert.equal(validateQuadShape(quadrilateral(0, 0, 40, 40)).code, 'area-too-small');
  assert.doesNotThrow(() => validateQuadShape(quadrilateral(0, 0, 300, 300)));
  assert.equal(validateQuadShape(quadrilateral(0, 0, 1000, 600)).ok, true);
});

test('blend shares sum to one and fall to zero on the other projector boundary', () => {
  const field = createBlendField(rectA, rectB);
  const mid = field.gains(700, 300);
  assert.ok(Math.abs(mid[0] + mid[1] - 1) < 1e-9);
  // On B's left edge (x=400) B is fully faded and A carries the pixel.
  const atBEdge = field.gains(401, 300);
  assert.ok(atBEdge[0] > 0.98, `A should dominate at B's edge, got ${atBEdge}`);
  // On A's right edge (x=1000) A is fully faded.
  const atAEdge = field.gains(999, 300);
  assert.ok(atAEdge[1] > 0.98, `B should dominate at A's edge, got ${atAEdge}`);
  // The handover midpoint is close to 50/50.
  const centre = field.gains(700, 300);
  assert.ok(Math.abs(centre[0] - 0.5) < 0.05);
});

test('blend is continuous across the overlap band', () => {
  const field = createBlendField(rectA, rectB);
  let previous = null;
  let maxStep = 0;
  for (let x = 400; x <= 1000; x += 1) {
    const gains = field.gains(x, 300);
    if (previous) {
      maxStep = Math.max(maxStep, Math.abs(gains[0] - previous[0]));
      assert.ok(Math.abs(gains[0] + gains[1] - 1) < 1e-9);
    }
    previous = gains;
  }
  assert.ok(maxStep < 0.02, `gain should change smoothly, max step ${maxStep}`);
});

test('distance helpers behave on a straight edge', () => {
  assert.equal(pointDistance({ x: 0, y: 0 }, { x: 3, y: 4 }), 5);
});
