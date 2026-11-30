// Per-segment hidden-line visibility for orthographic views.
//
// The key requirement this module implements: an edge that is only partly
// hidden must be split, and the decision cannot use one average depth for the
// whole edge. Every screen-space crossing between an edge and a triangle edge
// becomes a cut point; depth is re-evaluated inside each resulting interval.
// A second set of cuts comes from depth-plane crossings (where the edge dives
// behind a triangle while staying inside its projected area), so occlusion
// starting/ending inside a triangle is caught as well.

// Projected, occlusion-ready face. All 2D coordinates are in pixels;
// depths stay in world units along the camera forward axis.
function prepareFace(points3, projected) {
  const [i0, i1, i2] = points3;
  const p0 = projected[i0];
  const p1 = projected[i1];
  const p2 = projected[i2];

  const area2 = (p1.x - p0.x) * (p2.y - p0.y) - (p1.y - p0.y) * (p2.x - p0.x);
  if (!Number.isFinite(area2) || Math.abs(area2) <= 1e-9) return null; // edge-on / degenerate

  const minX = Math.min(p0.x, p1.x, p2.x);
  const maxX = Math.max(p0.x, p1.x, p2.x);
  const minY = Math.min(p0.y, p1.y, p2.y);
  const maxY = Math.max(p0.y, p1.y, p2.y);

  // Screen-space plane fit: depth = a*x + b*y + c.
  const det = (p1.x - p0.x) * (p2.y - p0.y) - (p2.x - p0.x) * (p1.y - p0.y);
  if (Math.abs(det) <= 1e-12) return null;
  const d1x = p1.x - p0.x;
  const d1y = p1.y - p0.y;
  const d2x = p2.x - p0.x;
  const d2y = p2.y - p0.y;
  const dd1 = p1.depth - p0.depth;
  const dd2 = p2.depth - p0.depth;
  const a = (dd1 * d2y - dd2 * d1y) / det;
  const b = (d1x * dd2 - d2x * dd1) / det;
  const c = p0.depth - a * p0.x - b * p0.y;

  // Triangle edge directions with orientation signs for inside tests.
  const verts = [p0, p1, p2];
  const edges = [];
  for (let k = 0; k < 3; k++) {
    const v = verts[k];
    const w = verts[(k + 1) % 3];
    const ex = w.x - v.x;
    const ey = w.y - v.y;
    const sign = Math.sign(ex * (verts[(k + 2) % 3].y - v.y) - ey * (verts[(k + 2) % 3].x - v.x));
    edges.push({ v, ex, ey, sign });
  }

  return { p0, p1, p2, minX, maxX, minY, maxY, a, b, c, edges };
}

// Signed edge function for point p against directed edge (v, v+e).
function edgeEval(edge, px, py) {
  return edge.ex * (py - edge.v.y) - edge.ey * (px - edge.v.x);
}

function pointInsideFace(face, px, py, eps) {
  if (px < face.minX - eps || px > face.maxX + eps || py < face.minY - eps || py > face.maxY + eps) {
    return false;
  }
  for (const edge of face.edges) {
    if (edge.sign === 0) continue;
    if (edge.sign * edgeEval(edge, px, py) < -eps) return false;
  }
  return true;
}

// Parameter interval [lo, hi] of segment p(t)=p0+t*d lying inside the face.
// Returns null when the segment misses the triangle.
function segmentFaceInterval(face, x0, y0, dx, dy, eps) {
  let lo = 0;
  let hi = 1;
  for (const edge of face.edges) {
    if (edge.sign === 0) continue;
    const g = edge.sign * edgeEval(edge, x0, y0);
    const h = edge.sign * (edge.ex * dy - edge.ey * dx);
    if (Math.abs(h) <= 1e-15) {
      if (g < -eps) return null; // parallel and outside
      continue;
    }
    const t = -g / h;
    if (h > 0) lo = Math.max(lo, t);
    else hi = Math.min(hi, t);
    if (lo > hi + 1e-12) return null;
  }
  if (hi - lo < 1e-12) return null;
  return [Math.max(0, lo), Math.min(1, hi)];
}

// Is the edge point at parameter t occluded by any prepared face?
// Coplanar geometry (depth difference within depthEps) never occludes.
function sampleOccluded(faces, x, y, edgeDepth, depthEps, eps) {
  for (const face of faces) {
    if (x < face.minX - eps || x > face.maxX + eps || y < face.minY - eps || y > face.maxY + eps) {
      continue;
    }
    if (!pointInsideFace(face, x, y, eps)) continue;
    const faceDepth = face.a * x + face.b * y + face.c;
    if (!Number.isFinite(faceDepth)) continue;
    if (faceDepth - edgeDepth > depthEps) return true;
  }
  return false;
}

// Compute visibility intervals for one projected edge.
// Returns segments with t ranges, each tagged visible/hidden.
function splitEdge(faceList, x0, y0, x1, y1, depth0, depth1, eps, depthEps) {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const cuts = new Set([0, 1]);

  for (const face of faceList) {
    // Cheap reject before the exact interval test.
    if (
      Math.min(x0, x1) > face.maxX + eps ||
      Math.max(x0, x1) < face.minX - eps ||
      Math.min(y0, y1) > face.maxY + eps ||
      Math.max(y0, y1) < face.minY - eps
    ) {
      continue;
    }
    const interval = segmentFaceInterval(face, x0, y0, dx, dy, eps);
    if (!interval) continue;
    cuts.add(interval[0]);
    cuts.add(interval[1]);

    // Depth-plane crossing inside the overlap: depthEdge(t) = depthFace(t).
    // Both are affine along the segment, so the difference has one root.
    const faceDepthAt0 = face.a * x0 + face.b * y0 + face.c;
    const faceDepthAt1 = face.a * x1 + face.b * y1 + face.c;
    const edgeRate = depth1 - depth0;
    const faceRate = faceDepthAt1 - faceDepthAt0;
    const rate = faceRate - edgeRate;
    const offset = faceDepthAt0 - depth0;
    if (Math.abs(rate) > 1e-15) {
      const t = -offset / rate;
      if (t > 1e-12 && t < 1 - 1e-12) cuts.add(t);
    }
  }

  const sorted = [...cuts]
    .filter((t) => Number.isFinite(t) && t >= -1e-12 && t <= 1 + 1e-12)
    .map((t) => Math.max(0, Math.min(1, t)))
    .sort((a, b) => a - b);

  const unique = [];
  for (const t of sorted) {
    if (unique.length === 0 || t - unique[unique.length - 1] > 1e-10) unique.push(t);
  }

  const intervals = [];
  for (let i = 0; i + 1 < unique.length; i++) {
    const t0 = unique[i];
    const t1 = unique[i + 1];
    if (t1 - t0 < 1e-9) continue;
    const tm = (t0 + t1) / 2;
    const xm = x0 + dx * tm;
    const ym = y0 + dy * tm;
    const edgeDepth = depth0 + (depth1 - depth0) * tm;
    const visible = !sampleOccluded(faceList, xm, ym, edgeDepth, depthEps, eps);
    intervals.push({ t0, t1, visible });
  }

  // Merge neighboring intervals with the same visibility verdict.
  const merged = [];
  for (const interval of intervals) {
    const last = merged[merged.length - 1];
    if (last && last.visible === interval.visible && Math.abs(last.t1 - interval.t0) <= 1e-9) {
      last.t1 = interval.t1;
    } else {
      merged.push({ ...interval });
    }
  }
  return merged;
}

// Main entry. `projected` is one {x,y,depth} per mesh vertex in pixel space.
// Returns per-edge records with concrete pixel segments. Edges whose
// projection collapses (orthographic degeneracy) produce no segments.
export function computeEdgeVisibility(mesh, projected, { depthEps, pixelEps, includeEdge = () => true } = {}) {
  const eps = pixelEps ?? 1e-6;
  const modelSize = Math.max(...mesh.bounds.size, 1e-9);
  const zEps = depthEps ?? modelSize * 1e-5;

  const faceList = [];
  for (let fi = 0; fi < mesh.faces.length; fi++) {
    if (!mesh.validFace[fi]) continue;
    const prepared = prepareFace(mesh.faces[fi], projected);
    if (prepared) faceList.push(prepared);
  }

  const results = [];
  for (let ei = 0; ei < mesh.edges.length; ei++) {
    const edge = mesh.edges[ei];
    if (!includeEdge(edge)) continue;
    const q0 = projected[edge.a];
    const q1 = projected[edge.b];
    const segLength = Math.hypot(q1.x - q0.x, q1.y - q0.y);
    if (!Number.isFinite(segLength) || segLength < 1e-7) continue; // projected degeneracy

    const intervals = splitEdge(faceList, q0.x, q0.y, q1.x, q1.y, q0.depth, q1.depth, eps, zEps);
    const segments = [];
    for (const interval of intervals) {
      const x0 = q0.x + (q1.x - q0.x) * interval.t0;
      const y0 = q0.y + (q1.y - q0.y) * interval.t0;
      const x1 = q0.x + (q1.x - q0.x) * interval.t1;
      const y1 = q0.y + (q1.y - q0.y) * interval.t1;
      if (![x0, y0, x1, y1].every(Number.isFinite)) continue; // never emit invalid coords
      if (Math.hypot(x1 - x0, y1 - y0) < 1e-7) continue;
      segments.push({ x0, y0, x1, y1, visible: interval.visible });
    }
    results.push({ edgeIndex: ei, edge, kind: edge.kind, segments });
  }
  return results;
}
