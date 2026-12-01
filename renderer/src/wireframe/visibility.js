// Hidden-line visibility for an orthographic view.
//
// The core idea is deliberately *not* "project the edge, compare one depth".
// For an orthographic camera:
//
//   * A triangle can only occlude a point if the projected point lies inside
//     the projected triangle.
//   * Inside one projected triangle the surface depth is an affine function of
//     the screen position, so along an edge both the edge depth and the
//     occluder depth are linear in the edge parameter t.
//
// Visibility therefore changes only at a finite set of t values: where the
// projected edge crosses a projected triangle boundary, and where the two
// depth functions cross. We collect those t values, test one point per interval
// and split the edge there. A long edge that is visible, hidden and visible
// again becomes three segments instead of one averaged verdict. See
// tests/wireframe.test.js for the "bar behind a step" fixture.

import { MeshError } from './mesh.js';
import { projectPoint } from './camera.js';
import { dot, lerp, normalize, sub } from './vec.js';

const T_EPS = 1e-9;
const BARY_EPS = 1e-7;
const FACING_EPS = 1e-9;

// Project the whole mesh once. Triangles that collapse to a line or a point in
// this view are dropped: they can neither occlude nor provide a usable screen
// shape, and dropping them keeps every downstream coordinate finite.
//
// Projected coordinates are snapped to a relative grid first. Floating-point
// noise otherwise makes two mathematically identical points differ in the last
// bit; a grid cell boundary could then fall *between* them, so a triangle's
// bounding box and a query point would be registered in different cells and an
// occluder exactly at a silhouette would be missed.
export function createProjection(topology, camera) {
  const diagonal = topology.modelDiagonal ?? 1;
  const snapGrid = Math.max(diagonal * 1e-9, 1e-12);
  const snap = (value) => Math.round(value / snapGrid) * snapGrid;
  const snapPoint = (p) => (p ? { x: snap(p.x), y: snap(p.y), depth: p.depth } : null);
  const projected = topology.positions.map((p) => snapPoint(projectPoint(camera, p)));

  const triangles = [];
  for (const tri of topology.triangles) {
    const [ia, ib, ic] = tri.indices;
    const a = projected[ia];
    const b = projected[ib];
    const c = projected[ic];
    if (!a || !b || !c) continue;
    const doubles = [a.x, a.y, b.x, b.y, c.x, c.y, a.depth, b.depth, c.depth];
    if (!doubles.every(Number.isFinite)) continue;
    const area = (b.x - a.x) * (c.y - a.y) - (c.x - a.x) * (b.y - a.y);
    if (Math.abs(area) < 1e-12) continue;
    triangles.push({
      index: tri.index,
      a, b, c,
      depths: [a.depth, b.depth, c.depth],
      area,
      minX: Math.min(a.x, b.x, c.x),
      maxX: Math.max(a.x, b.x, c.x),
      minY: Math.min(a.y, b.y, c.y),
      maxY: Math.max(a.y, b.y, c.y),
    });
  }

  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  let any = false;
  for (const p of projected) {
    if (!p) continue;
    any = true;
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  if (!any || !Number.isFinite(minX) || minX === Infinity) {
    return { projected, triangles: [], grid: null, bounds: null };
  }
  const grid = new ProjectionGrid(minX, minY, maxX, maxY, triangles);
  return { projected, triangles, grid, bounds: { minX, minY, maxX, maxY } };
}

// Uniform grid over the projected mesh. Each triangle is registered in every
// cell its screen-space bounding box touches, so a point/box query is O(nearby).
class ProjectionGrid {
  constructor(minX, minY, maxX, maxY, triangles) {
    const width = Math.max(maxX - minX, 1e-9);
    const height = Math.max(maxY - minY, 1e-9);
    const side = Math.max(1, Math.min(96, Math.ceil(Math.sqrt(Math.max(triangles.length, 1)) * 2)));
    this.minX = minX;
    this.minY = minY;
    this.cols = side;
    this.rows = side;
    this.cellW = width / side;
    this.cellH = height / side;
    this.cells = Array.from({ length: side * side }, () => []);
    for (const tri of triangles) {
      for (let y = this.row(tri.minY); y <= this.row(tri.maxY); y += 1) {
        for (let x = this.column(tri.minX); x <= this.column(tri.maxX); x += 1) {
          this.cells[y * this.cols + x].push(tri);
        }
      }
    }
  }

  column(x) {
    return Math.max(0, Math.min(this.cols - 1, Math.floor((x - this.minX) / this.cellW)));
  }

  row(y) {
    return Math.max(0, Math.min(this.rows - 1, Math.floor((y - this.minY) / this.cellH)));
  }

  queryPoint(x, y) {
    return this.cells[this.row(y) * this.cols + this.column(x)];
  }

  queryBox(minX, minY, maxX, maxY) {
    const seen = new Set();
    const out = [];
    for (let y = this.row(minY); y <= this.row(maxY); y += 1) {
      for (let x = this.column(minX); x <= this.column(maxX); x += 1) {
        for (const tri of this.cells[y * this.cols + x]) {
          if (seen.has(tri.index)) continue;
          seen.add(tri.index);
          out.push(tri);
        }
      }
    }
    return out;
  }
}

function barycentric(tri, x, y) {
  const { a, b, c, area } = tri;
  const wa = ((b.x - x) * (c.y - y) - (c.x - x) * (b.y - y)) / area;
  const wb = ((c.x - x) * (a.y - y) - (a.x - x) * (c.y - y)) / area;
  const wc = 1 - wa - wb;
  return [wa, wb, wc];
}

function triangleDepth(tri, x, y) {
  const [wa, wb, wc] = barycentric(tri, x, y);
  return wa * tri.depths[0] + wb * tri.depths[1] + wc * tri.depths[2];
}

function covers(tri, x, y) {
  const [wa, wb, wc] = barycentric(tri, x, y);
  return wa >= -BARY_EPS && wb >= -BARY_EPS && wc >= -BARY_EPS;
}

// Hidden = another triangle covers the screen point and its surface at that
// point is closer to the eye than the point being tested by more than `bias`.
// Depth grows away from the eye, so "closer" means a smaller depth.
export function isPointOccluded(projection, x, y, depth, bias) {
  if (!projection.grid) return false;
  for (const tri of projection.grid.queryPoint(x, y)) {
    if (!covers(tri, x, y)) continue;
    if (triangleDepth(tri, x, y) < depth - bias) return true;
  }
  return false;
}

function depthCrossingT(tri, x0, y0, z0, x1, y1, z1, bias) {
  const f0 = z0 - triangleDepth(tri, x0, y0) - bias;
  const f1 = z1 - triangleDepth(tri, x1, y1) - bias;
  const span = f1 - f0;
  if (!(Math.abs(span) > 1e-14)) return null;
  const t = -f0 / span;
  if (!(t > T_EPS && t < 1 - T_EPS)) return null;
  const x = x0 + (x1 - x0) * t;
  const y = y0 + (y1 - y0) * t;
  if (!covers(tri, x, y)) return null; // crossing outside this triangle
  return t;
}

function segmentIntersectionT(x0, y0, x1, y1, sx0, sy0, sx1, sy1) {
  const rx = x1 - x0;
  const ry = y1 - y0;
  const sx = sx1 - sx0;
  const sy = sy1 - sy0;
  const denom = rx * sy - ry * sx;
  if (Math.abs(denom) < 1e-14) return null;
  const qpx = sx0 - x0;
  const qpy = sy0 - y0;
  const t = (qpx * sy - qpy * sx) / denom;
  const u = (qpx * ry - qpy * rx) / denom;
  if (!(t > T_EPS && t < 1 - T_EPS)) return null;
  if (u < -BARY_EPS || u > 1 + BARY_EPS) return null;
  return t;
}

// Every t where visibility along the edge could change, sorted and deduped.
export function findVisibilityBreaks(projection, x0, y0, z0, x1, y1, z1, bias) {
  if (!projection.grid) return [];
  const candidates = projection.grid.queryBox(
    Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1),
  );
  const breaks = [];
  for (const tri of candidates) {
    for (const [pa, pb] of [[tri.a, tri.b], [tri.b, tri.c], [tri.c, tri.a]]) {
      const t = segmentIntersectionT(x0, y0, x1, y1, pa.x, pa.y, pb.x, pb.y);
      if (t !== null) breaks.push(t);
    }
    const t = depthCrossingT(tri, x0, y0, z0, x1, y1, z1, bias);
    if (t !== null) breaks.push(t);
  }
  breaks.sort((p, q) => p - q);
  const unique = [];
  for (const t of breaks) {
    if (unique.length === 0 || t - unique[unique.length - 1] > 1e-7) unique.push(t);
  }
  return unique;
}

// Split one 3D edge into visible/hidden pieces. Both endpoints' projected and
// 3D coordinates are required so each piece carries exact 3D and 2D geometry;
// the SVG only uses the 2D part, while callers can inspect the 3D part.
export function splitEdgeVisibility(projection, endpoints3D, endpoints2D, bias) {
  const [p0, p1] = endpoints3D;
  const [q0, q1] = endpoints2D;
  if (![q0.x, q0.y, q1.x, q1.y].every(Number.isFinite)) return [];
  const breaks = findVisibilityBreaks(projection, q0.x, q0.y, q0.depth, q1.x, q1.y, q1.depth, bias);
  const params = [0, ...breaks, 1];
  const pieces = [];
  for (let i = 0; i < params.length - 1; i += 1) {
    const t0 = params[i];
    const t1 = params[i + 1];
    if (!(t1 - t0 > 1e-7)) continue;
    const tm = (t0 + t1) / 2;
    const x = q0.x + (q1.x - q0.x) * tm;
    const y = q0.y + (q1.y - q0.y) * tm;
    const depth = q0.depth + (q1.depth - q0.depth) * tm;
    const hidden = isPointOccluded(projection, x, y, depth, bias);
    const last = pieces[pieces.length - 1];
    if (last && last.hidden === hidden) last.t1 = t1;
    else pieces.push({ t0, t1, hidden });
  }
  return pieces.map((piece) => {
    return {
      t0: piece.t0,
      t1: piece.t1,
      hidden: piece.hidden,
      start3D: lerp(p0, p1, piece.t0),
      end3D: lerp(p0, p1, piece.t1),
      start2D: {
        x: q0.x + (q1.x - q0.x) * piece.t0,
        y: q0.y + (q1.y - q0.y) * piece.t0,
        depth: q0.depth + (q1.depth - q0.depth) * piece.t0,
      },
      end2D: {
        x: q0.x + (q1.x - q0.x) * piece.t1,
        y: q0.y + (q1.y - q0.y) * piece.t1,
        depth: q0.depth + (q1.depth - q0.depth) * piece.t1,
      },
    };
  });
}

export function buildWireframe(topology, camera, {
  showTriangulation = false,
  hiddenBias,
} = {}) {
  if (!topology || !Array.isArray(topology.edges) || !Array.isArray(topology.triangles)) {
    throw new MeshError('buildWireframe needs topology');
  }
  const projection = createProjection(topology, camera);
  const direction = normalize(sub(camera.eye, camera.target));
  if (!direction) throw new MeshError('camera direction is degenerate');
  const diagonal = topology.modelDiagonal ?? 1;
  const bias = hiddenBias ?? Math.max(diagonal * 1e-5, 1e-9);

  const segments = [];
  const stats = {
    edges: topology.edges.length,
    drawnEdges: 0,
    degenerateEdges: 0,
    silhouetteEdges: 0,
    creaseEdges: 0,
    triangulationEdges: 0,
    visibleSegments: 0,
    hiddenSegments: 0,
    splitEdges: 0,
  };

  for (const edge of topology.edges) {
    const q0 = projection.projected[edge.a];
    const q1 = projection.projected[edge.b];
    if (!q0 || !q1 || ![q0.x, q0.y, q1.x, q1.y].every(Number.isFinite)) {
      stats.degenerateEdges += 1;
      continue;
    }
    if (Math.hypot(q1.x - q0.x, q1.y - q0.y) < 1e-9) {
      // Edge parallel to the view ray: its projection is a single point. There
      // is no line to draw and no meaningful vector output.
      stats.degenerateEdges += 1;
      continue;
    }

    const adjacent = edge.faces.map((index) => topology.triangles[index]).filter(Boolean);
    const front = adjacent.map((tri) => dot(tri.normal, direction) > FACING_EPS);
    // Boundary and non-manifold edges have no second face to compare, so they
    // stay creases; that also keeps open meshes legible.
    let kind;
    if (edge.kind === 'boundary' || edge.kind === 'non-manifold') kind = 'crease';
    else if (adjacent.length === 2 && front[0] !== front[1]) kind = 'silhouette';
    else if (edge.kind === 'smooth') kind = 'triangulation';
    else kind = 'crease';
    if (kind === 'triangulation' && !showTriangulation) continue;

    const pieces = splitEdgeVisibility(
      projection,
      [topology.positions[edge.a], topology.positions[edge.b]],
      [q0, q1],
      bias,
    );
    if (pieces.length === 0) {
      stats.degenerateEdges += 1;
      continue;
    }

    stats.drawnEdges += 1;
    if (kind === 'silhouette') stats.silhouetteEdges += 1;
    else if (kind === 'crease') stats.creaseEdges += 1;
    else stats.triangulationEdges += 1;
    if (pieces.length > 1) stats.splitEdges += 1;

    const groups = [...new Set(adjacent.map((tri) => tri.group))].sort();
    for (const piece of pieces) {
      if (![piece.start2D.x, piece.start2D.y, piece.end2D.x, piece.end2D.y].every(Number.isFinite)) continue;
      if (Math.hypot(piece.end2D.x - piece.start2D.x, piece.end2D.y - piece.start2D.y) < 1e-9) continue;
      segments.push({
        edge: edge.index,
        kind,
        hidden: piece.hidden,
        groups,
        t0: piece.t0,
        t1: piece.t1,
        start: piece.start2D,
        end: piece.end2D,
        start3D: piece.start3D,
        end3D: piece.end3D,
      });
      if (piece.hidden) stats.hiddenSegments += 1;
      else stats.visibleSegments += 1;
    }
  }

  return {
    camera,
    projection,
    segments,
    stats,
    bounds: projection.bounds,
  };
}
