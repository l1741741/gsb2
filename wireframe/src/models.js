// Built-in sample solids and the 2D extrusion tooling used to build them.
// Every solid is an oriented triangle mesh produced by ear-clipping polygon
// caps, so coplanar cap faces share genuine 'flat' edges after welding.

import { buildMeshFromPolygons } from './mesh.js';

function signedArea2D(ring) {
  let area = 0;
  for (let i = 0; i < ring.length; i++) {
    const [x1, y1] = ring[i];
    const [x2, y2] = ring[(i + 1) % ring.length];
    area += x1 * y2 - y1 * x2;
  }
  return area / 2;
}

function ensureCCW(ring) {
  return signedArea2D(ring) >= 0 ? ring.slice() : ring.slice().reverse();
}

function ensureCW(ring) {
  return signedArea2D(ring) <= 0 ? ring.slice() : ring.slice().reverse();
}

function cross2(ax, ay, bx, by) {
  return ax * by - ay * bx;
}

// Drop vertices lying on the straight segment between their neighbors, plus
// any consecutive duplicate points (including a closing point equal to the
// first). Without this, an ear clipped at a collinear notch or a repeated
// vertex produces an overlapping or zero-area triangle.
// `protected` lists coordinates used as hole-bridge points: they repeat on
// purpose to form the two coincident connector edges and must never be removed.
function simplifyCollinear(contour, eps, protectedCoords = new Set()) {
  const n = contour.length;
  if (n <= 3) return contour.slice();
  const keep = contour.map(() => true);
  const isProtected = (p) => protectedCoords.has(`${p[0]},${p[1]}`);
  for (let i = 0; i < n; i++) {
    const prev = contour[(i - 1 + n) % n];
    const cur = contour[i];
    const next = contour[(i + 1) % n];
    const duplicated = Math.abs(cur[0] - prev[0]) <= eps && Math.abs(cur[1] - prev[1]) <= eps;
    if (duplicated) {
      keep[i] = false; // consecutive repeats are always accidental
      continue;
    }
    if (isProtected(cur)) continue;
    const ex = next[0] - prev[0];
    const ey = next[1] - prev[1];
    const crossVal = cross2(ex, ey, cur[0] - prev[0], cur[1] - prev[1]);
    if (Math.abs(crossVal) <= eps && cur !== prev && cur !== next) {
      // Collinear; it is a removable midpoint only when inside the span.
      const inside =
        Math.min(prev[0], next[0]) - eps <= cur[0] && cur[0] <= Math.max(prev[0], next[0]) + eps &&
        Math.min(prev[1], next[1]) - eps <= cur[1] && cur[1] <= Math.max(prev[1], next[1]) + eps;
      if (inside) keep[i] = false;
    }
  }
  const out = contour.filter((_, i) => keep[i]);
  return out.length >= 3 ? out : contour.slice();
}

// Ear clipping for a simple (possibly weakly convex / collinear) polygon.
// Returns index triples referencing the input contour order.
export function earClip(contourRaw, protectedCoords) {
  const contour = simplifyCollinear(contourRaw, 1e-9 * Math.max(
    ...contourRaw.flat().map(Math.abs),
    1,
  ), protectedCoords);
  const n = contour.length;
  if (n < 3) throw new Error('polygon needs at least three vertices');
  const order = contour.map((_, i) => i);
  if (signedArea2D(contour) < 0) order.reverse();

  const span = (() => {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const [x, y] of contour) {
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
    }
    return Math.max(maxX - minX, maxY - minY, 1);
  })();
  const eps = span * 1e-10;

  const isConvex = (i0, i1, i2) => {
    const a = contour[i0];
    const b = contour[i1];
    const c = contour[i2];
    return cross2(b[0] - a[0], b[1] - a[1], c[0] - b[0], c[1] - b[1]) >= -eps * span;
  };

  const pointInTriangleStrict = (p, a, b, c) => {
    const d1 = cross2(b[0] - a[0], b[1] - a[1], p[0] - a[0], p[1] - a[1]);
    const d2 = cross2(c[0] - b[0], c[1] - b[1], p[0] - b[0], p[1] - b[1]);
    const d3 = cross2(a[0] - c[0], a[1] - c[1], p[0] - c[0], p[1] - c[1]);
    return d1 > eps * span && d2 > eps * span && d3 > eps * span;
  };

  const triangles = [];
  let guard = n * n + 4;
  while (order.length > 3) {
    let ear = -1;
    for (let k = 0; k < order.length; k++) {
      const len = order.length;
      const i0 = order[(k - 1 + len) % len];
      const i1 = order[k];
      const i2 = order[(k + 1) % len];
      if (!isConvex(i0, i1, i2)) continue;
      let blocked = false;
      for (const q of order) {
        if (q === i0 || q === i1 || q === i2) continue;
        if (pointInTriangleStrict(contour[q], contour[i0], contour[i1], contour[i2])) {
          blocked = true;
          break;
        }
      }
      if (!blocked) {
        ear = k;
        break;
      }
    }
    if (ear < 0) throw new Error('ear clipping failed: polygon is not simple');
    const len = order.length;
    triangles.push([order[(ear - 1 + len) % len], order[ear], order[(ear + 1) % len]]);
    order.splice(ear, 1);
    if (--guard <= 0) throw new Error('ear clipping failed: iteration limit reached');
  }
  triangles.push([order[0], order[1], order[2]]);
  return triangles;
}

// Bridges each hole into the outer ring with a pair of coincident
// zero-width connector edges, producing one simple contour that ear clipping
// can consume. The outer ring closes back onto its bridge point M, then the
// hole ring closes back onto its bridge point P; the implicit closure P -> M
// is the second connector, mirroring the explicit M -> P edge.
export function triangulateWithHoles(outerRaw, holesRaw = []) {
  let contour = ensureCCW(outerRaw);
  const holes = holesRaw.map((hole) => ensureCW(hole));
  const protectedCoords = new Set();

  for (const hole of holes) {
    let best = null;
    for (let oi = 0; oi < contour.length; oi++) {
      for (let hi = 0; hi < hole.length; hi++) {
        const dx = contour[oi][0] - hole[hi][0];
        const dy = contour[oi][1] - hole[hi][1];
        const d2 = dx * dx + dy * dy;
        if (!best || d2 < best.d2) best = { oi, hi, d2 };
      }
    }
    const { oi, hi } = best;
    const outerPoint = contour[oi];
    const holePoint = hole[hi];
    protectedCoords.add(`${outerPoint[0]},${outerPoint[1]}`);
    protectedCoords.add(`${holePoint[0]},${holePoint[1]}`);

    const merged = [];
    for (let k = 0; k < contour.length; k++) merged.push(contour[(oi + k) % contour.length]);
    merged.push(outerPoint); // close the outer ring at the bridge point M
    for (let k = 0; k < hole.length; k++) merged.push(hole[(hi + k) % hole.length]);
    merged.push(holePoint); // close the hole ring at the bridge point P
    contour = merged;
  }
  return { contour, triangles: earClip(contour, protectedCoords) };
}

// Extrudes a planar polygon (with optional holes) along -z by `depth`.
// Front cap sits at z = 0 with outward normal +z; back cap at z = -depth.
export function extrudePolygon(outerRaw, holesRaw, depth, name = 'extrusion') {
  const outer = ensureCCW(outerRaw);
  const holes = holesRaw.map((hole) => ensureCW(hole));
  const { contour, triangles: capTriangles } = triangulateWithHoles(outer, holes);

  const positions = [];
  const polygons = [];
  const pushVertex = ([x, y, z]) => {
    positions.push(x, y, z);
    return positions.length / 3 - 1;
  };

  // Front cap (CCW, normal +z).
  const frontOffset = positions.length / 3;
  for (const [x, y] of contour) pushVertex([x, y, 0]);
  for (const tri of capTriangles) polygons.push(tri.map((i) => frontOffset + i));

  // Back cap: same footprint, reversed winding so the normal points to -z.
  const backOffset = positions.length / 3;
  for (const [x, y] of contour) pushVertex([x, y, -depth]);
  for (const tri of capTriangles) polygons.push([tri[2], tri[1], tri[0]].map((i) => backOffset + i));

  // Side walls. Outer ring is CCW; hole rings are CW so their wall order flips.
  const buildWall = (ring, isHole) => {
    const f = ring.map(([x, y]) => pushVertex([x, y, 0]));
    const b = ring.map(([x, y]) => pushVertex([x, y, -depth]));
    for (let i = 0; i < ring.length; i++) {
      const j = (i + 1) % ring.length;
      // CCW ring: [Fi, Bi, Bj, Fj] faces outward; CW ring uses the reverse.
      const quad = isHole ? [f[i], f[j], b[j], b[i]] : [f[i], b[i], b[j], f[j]];
      polygons.push([quad[0], quad[1], quad[2]]);
      polygons.push([quad[0], quad[2], quad[3]]);
    }
  };
  buildWall(outer, false);
  for (const hole of holes) buildWall(hole, true);

  const mesh = buildMeshFromPolygons(positions, polygons);
  mesh.name = name;
  return mesh;
}

// L-profile step block: two fused steps, one continuous front/back cap.
// The cap triangulation creates coplanar 'flat' edges; the step creates creases.
export function buildSteppedBlock() {
  const profile = [
    [0, 0],
    [4, 0],
    [4, 1],
    [1, 1],
    [1, 3],
    [0, 3],
  ];
  const mesh = extrudePolygon(profile, [], 2, 'stepped-block');
  mesh.description = 'L 形阶梯块：用于检查局部遮挡、共面边和背面隐藏线。';
  return mesh;
}

function circleRing(cx, cy, radius, segments) {
  const ring = [];
  for (let i = 0; i < segments; i++) {
    const angle = (2 * Math.PI * i) / segments;
    ring.push([cx + radius * Math.cos(angle), cy + radius * Math.sin(angle)]);
  }
  return ring;
}

// Rectangular plate with a round through-hole. The hole rim is a closed loop
// of crease edges; its back rim must show as dashed hidden lines in 3/4 views.
export function buildHoledBlock() {
  const outer = [
    [0, 0],
    [4, 0],
    [4, 3],
    [0, 3],
  ];
  const hole = circleRing(2, 1.5, 0.8, 24);
  const mesh = extrudePolygon(outer, [hole], 1.5, 'holed-block');
  mesh.description = '带圆孔板件：用于检查通孔内壁、孔沿折边和分段遮挡。';
  return mesh;
}

// Plain closed box, handy for orthographic sanity checks.
export function buildBox(width = 2, height = 2, depth = 2) {
  const outer = [
    [0, 0],
    [width, 0],
    [width, height],
    [0, height],
  ];
  const mesh = extrudePolygon(outer, [], depth, 'box');
  mesh.description = '长方体：正交视图基线。';
  return mesh;
}
