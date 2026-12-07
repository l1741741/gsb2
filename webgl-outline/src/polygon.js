// Ear-clipping triangulation for simple (non-self-intersecting) polygons.
// The built-in L profile is convex-decomposable, but a real ear clipper keeps
// the geometry module honest if more profiles are added later.

// Returns index triples into `polygon` (array of [x, y] points).
export function triangulatePolygon(polygon) {
  const count = polygon.length;
  if (count < 3) return [];

  const signedArea = polygonArea(polygon);
  if (signedArea === 0) throw new RangeError('polygon has zero area');
  const ccw = signedArea > 0;

  // Work on a mutable index ring; keep the input ordering untouched.
  const ring = polygon.map((_, index) => index);
  const triangles = [];
  let guard = 0;

  while (ring.length > 3 && guard < count * count) {
    let clipped = false;
    for (let i = 0; i < ring.length; i += 1) {
      const a = ring[(i - 1 + ring.length) % ring.length];
      const b = ring[i];
      const c = ring[(i + 1) % ring.length];
      if (!isEar(polygon, ring, a, b, c, ccw)) continue;
      triangles.push([a, b, c]);
      ring.splice(i, 1);
      clipped = true;
      break;
    }
    if (!clipped) {
      throw new RangeError('polygon is not a simple polygon, cannot triangulate');
    }
    guard += 1;
  }
  if (ring.length === 3) triangles.push([ring[0], ring[1], ring[2]]);
  return triangles;
}

export function polygonArea(polygon) {
  let twiceArea = 0;
  for (let i = 0; i < polygon.length; i += 1) {
    const [ax, ay] = polygon[i];
    const [bx, by] = polygon[(i + 1) % polygon.length];
    twiceArea += ax * by - bx * ay;
  }
  return twiceArea / 2;
}

function isEar(points, ring, a, b, c, ccw) {
  const pa = points[a];
  const pb = points[b];
  const pc = points[c];
  const turn = cross2(pa, pb, pc);
  // A reflex vertex cannot host an ear.
  if (ccw && turn <= 0) return false;
  if (!ccw && turn >= 0) return false;

  for (const index of ring) {
    if (index === a || index === b || index === c) continue;
    if (pointInTriangle(points[index], pa, pb, pc)) return false;
  }
  return true;
}

function pointInTriangle(p, a, b, c) {
  const c1 = cross2(a, b, p);
  const c2 = cross2(b, c, p);
  const c3 = cross2(c, a, p);
  const hasNeg = c1 < 0 || c2 < 0 || c3 < 0;
  const hasPos = c1 > 0 || c2 > 0 || c3 > 0;
  return !(hasNeg && hasPos);
}

function cross2(a, b, c) {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}
