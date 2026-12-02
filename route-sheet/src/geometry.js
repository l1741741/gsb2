// Planar polyline geometry for transit-style route sheets.
//
// The important distinction in this module is between:
//   - shared segments: two routes cover the same geometric segment for a
//     non-zero distance (merged into "corridors" with parallel lanes), and
//   - point intersections: routes cross or touch at a single point.
// Near-parallel routes that never share geometry are reported separately with
// their minimum distance so zoom-level legibility can be judged.

const ANGLE_EPSILON = 1e-7;

export function distance(a, b) {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

function sub(a, b) {
  return { x: a.x - b.x, y: a.y - b.y };
}

function add(a, b) {
  return { x: a.x + b.x, y: a.y + b.y };
}

function scale(v, k) {
  return { x: v.x * k, y: v.y * k };
}

function dot(a, b) {
  return a.x * b.x + a.y * b.y;
}

function cross(a, b) {
  return a.x * b.y - a.y * b.x;
}

function clamp01(value) {
  return Math.min(1, Math.max(0, value));
}

export function lerpPoint(a, b, t) {
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
}

// Intersection of segments a-b and c-d. Returns one of:
//   { type: 'none' }
//   { type: 'point', point, t, u }
//   { type: 'collinear', t0, t1, u0, u1 }  // overlap interval on each segment
export function segmentIntersection(a, b, c, d, tolerance = 1e-6) {
  const r = sub(b, a);
  const s = sub(d, c);
  const rLen = Math.hypot(r.x, r.y);
  const sLen = Math.hypot(s.x, s.y);
  const denom = cross(r, s);
  const angleEps = ANGLE_EPSILON * Math.max(1, rLen, sLen);
  const qp = sub(c, a);

  if (Math.abs(denom) > angleEps) {
    const t = cross(qp, s) / denom;
    const u = cross(qp, r) / denom;
    if (t >= -ANGLE_EPSILON && t <= 1 + ANGLE_EPSILON && u >= -ANGLE_EPSILON && u <= 1 + ANGLE_EPSILON) {
      return { type: 'point', point: add(a, scale(r, clamp01(t))), t: clamp01(t), u: clamp01(u) };
    }
    return { type: 'none' };
  }

  // Parallel: collinear only if c lies on the line through a-b. The cross
  // product magnitude scales with segment length, so compare against a
  // relative threshold (tolerance in perpendicular units per unit length)
  // plus an absolute floor for very short segments.
  const collinearLimit = tolerance * Math.max(1, rLen);
  if (Math.abs(cross(qp, r)) > collinearLimit + tolerance) {
    return { type: 'none' };
  }
  if (rLen === 0 || sLen === 0) {
    if (distance(a, c) <= tolerance) {
      return { type: 'point', point: { ...a }, t: 0, u: 0 };
    }
    return { type: 'none' };
  }

  const len2 = dot(r, r);
  const t0 = dot(sub(c, a), r) / len2;
  const t1 = dot(sub(d, a), r) / len2;
  const lo = Math.max(0, Math.min(t0, t1));
  const hi = Math.min(1, Math.max(t0, t1));
  if (hi < lo - ANGLE_EPSILON) return { type: 'none' };
  const ct0 = clamp01(lo);
  const ct1 = clamp01(hi);
  // Map the interval back onto c-d parameter via projection.
  const uAt = (point) => (sLen === 0 ? 0 : clamp01(dot(sub(point, c), s) / dot(s, s)));
  const p0 = lerpPoint(a, b, ct0);
  const p1 = lerpPoint(a, b, ct1);
  const u0 = uAt(p0);
  const u1 = uAt(p1);
  return {
    type: 'collinear',
    t0: ct0,
    t1: ct1,
    u0: Math.min(u0, u1),
    u1: Math.max(u0, u1),
  };
}

export function polylineLength(points) {
  let total = 0;
  for (let i = 1; i < points.length; i += 1) total += distance(points[i - 1], points[i]);
  return total;
}

// Cumulative distance at each vertex.
function prefixLengths(points) {
  const prefix = [0];
  for (let i = 1; i < points.length; i += 1) {
    prefix.push(prefix[i - 1] + distance(points[i - 1], points[i]));
  }
  return prefix;
}

// Point and unit tangent at distance s along a polyline.
export function pointAtDistance(points, s) {
  const prefix = prefixLengths(points);
  const total = prefix[prefix.length - 1];
  const target = Math.min(Math.max(s, 0), total);
  for (let i = 1; i < points.length; i += 1) {
    if (target <= prefix[i] || i === points.length - 1) {
      const segLen = prefix[i] - prefix[i - 1] || 1;
      const t = Math.min(1, (target - prefix[i - 1]) / segLen);
      const point = lerpPoint(points[i - 1], points[i], t);
      const tangent = scale(sub(points[i], points[i - 1]), 1 / segLen);
      return { point, tangent };
    }
  }
  const last = points[points.length - 1];
  return { point: { ...last }, tangent: { x: 1, y: 0 } };
}

function segmentNormal(a, b) {
  const v = sub(b, a);
  const len = Math.hypot(v.x, v.y) || 1;
  return { x: -v.y / len, y: v.x / len };
}

// Offset a polyline by a constant perpendicular distance, using miter joins
// clamped so sharp corners do not spike.
export function offsetPolyline(points, offset, miterLimit = 2.5) {
  if (offset === 0 || points.length < 2) return points.map((p) => ({ ...p }));
  const normals = [];
  for (let i = 0; i < points.length - 1; i += 1) {
    normals.push(segmentNormal(points[i], points[i + 1]));
  }
  return points.map((point, i) => {
    let normal;
    if (i === 0) {
      normal = normals[0];
    } else if (i === points.length - 1) {
      normal = normals[normals.length - 1];
    } else {
      const n0 = normals[i - 1];
      const n1 = normals[i];
      const miter = add(n0, n1);
      const miterLen = Math.hypot(miter.x, miter.y);
      if (miterLen < 1e-6) {
        normal = n1;
      } else {
        const unit = scale(miter, 1 / miterLen);
        const scaleFactor = Math.min(1 / Math.max(miterLen / 2, 1e-6), miterLimit);
        normal = scale(unit, scaleFactor);
      }
    }
    return { x: point.x + normal.x * offset, y: point.y + normal.y * offset };
  });
}

function pointToSegmentDistance(point, a, b) {
  const v = sub(b, a);
  const len2 = dot(v, v) || 1;
  const t = clamp01(dot(sub(point, a), v) / len2);
  const projected = lerpPoint(a, b, t);
  return { distance: distance(point, projected), a: point, b: projected };
}

// Minimum distance between two straight segments. For non-intersecting
// segments the closest pair always involves an endpoint of one segment
// projected onto the other; a true crossing has distance zero.
function minimumSegmentDistance(a, b, c, d) {
  const hit = segmentIntersection(a, b, c, d);
  if (hit.type === 'point') {
    return { distance: 0, a: hit.point, b: { ...hit.point } };
  }
  const candidates = [
    pointToSegmentDistance(a, c, d),
    pointToSegmentDistance(b, c, d),
    pointToSegmentDistance(c, a, b),
    pointToSegmentDistance(d, a, b),
  ];
  return candidates.reduce((best, current) => (current.distance < best.distance ? current : best));
}

class UnionFind {
  constructor() {
    this.parent = new Map();
  }

  find(key) {
    if (!this.parent.has(key)) this.parent.set(key, key);
    let root = key;
    while (this.parent.get(root) !== root) root = this.parent.get(root);
    let current = key;
    while (this.parent.get(current) !== root) {
      const next = this.parent.get(current);
      this.parent.set(current, root);
      current = next;
    }
    return root;
  }

  union(a, b) {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent.set(rb, ra);
  }
}

function snapPoint(point, clusters, tolerance) {
  for (const cluster of clusters) {
    if (distance(cluster.point, point) <= tolerance) {
      return cluster.id;
    }
  }
  const id = clusters.length;
  clusters.push({ id, point: { ...point } });
  return id;
}

function nearestSegmentIndex(points, point) {
  let best = { index: 0, d: Infinity };
  for (let i = 0; i < points.length - 1; i += 1) {
    const v = sub(points[i + 1], points[i]);
    const t = clamp01(dot(sub(point, points[i]), v) / (dot(v, v) || 1));
    const projected = lerpPoint(points[i], points[i + 1], t);
    const d = distance(point, projected);
    if (d < best.d) best = { index: i, d };
  }
  return best.index;
}

function nearestDistance(points, point) {
  const prefix = prefixLengths(points);
  const index = nearestSegmentIndex(points, point);
  const v = sub(points[index + 1], points[index]);
  const t = clamp01(dot(sub(point, points[index]), v) / (dot(v, v) || 1));
  const segLen = prefix[index + 1] - prefix[index];
  return prefix[index] + segLen * t;
}

// Normalized routes: [{ id, points: [{x,y} ...], style }]
export function analyzeNetwork(routes, tolerance = 0.5) {
  const prefixes = new Map(routes.map((route) => [route.id, prefixLengths(route.points)]));
  const lengthAt = (routeId, segmentIndex, t) => {
    const prefix = prefixes.get(routeId);
    const segLen = prefix[segmentIndex + 1] - prefix[segmentIndex];
    return prefix[segmentIndex] + segLen * t;
  };

  const pointHits = [];
  const sharedIntervals = [];
  const minDistances = [];

  for (let i = 0; i < routes.length; i += 1) {
    for (let j = i + 1; j < routes.length; j += 1) {
      const ra = routes[i];
      const rb = routes[j];
      let pairBest = { distance: Infinity, a: null, b: null };
      let pairHasPointHit = false;
      const intervals = [];
      const points = [];
      for (let ai = 0; ai < ra.points.length - 1; ai += 1) {
        for (let bi = 0; bi < rb.points.length - 1; bi += 1) {
          const hit = segmentIntersection(
            ra.points[ai], ra.points[ai + 1],
            rb.points[bi], rb.points[bi + 1],
            tolerance,
          );
          if (hit.type === 'point') {
            pairHasPointHit = true;
            points.push({
              point: hit.point,
              a: { segment: ai, s: lengthAt(ra.id, ai, hit.t) },
              b: { segment: bi, s: lengthAt(rb.id, bi, hit.u) },
            });
          } else if (hit.type === 'collinear' && hit.t1 - hit.t0 > ANGLE_EPSILON) {
            intervals.push({
              aSegment: ai,
              bSegment: bi,
              aStart: lengthAt(ra.id, ai, hit.t0),
              aEnd: lengthAt(ra.id, ai, hit.t1),
              bStart: lengthAt(rb.id, bi, hit.u0),
              bEnd: lengthAt(rb.id, bi, hit.u1),
            });
          }
          if (hit.type === 'none') {
            const md = minimumSegmentDistance(
              ra.points[ai], ra.points[ai + 1],
              rb.points[bi], rb.points[bi + 1],
            );
            if (md.distance < pairBest.distance) pairBest = md;
          }
        }
      }
      if (intervals.length > 0) sharedIntervals.push({ routeIds: [ra.id, rb.id], intervals });
      // A near-touch (e.g. one route ends within tolerance of another route's
      // vertex or segment) is a junction, not a near-parallel run.
      if (!pairHasPointHit && Number.isFinite(pairBest.distance) && pairBest.distance <= tolerance) {
        pairHasPointHit = true;
        points.push({
          point: { ...pairBest.a },
          a: { segment: nearestSegmentIndex(ra.points, pairBest.a), s: nearestDistance(ra.points, pairBest.a) },
          b: { segment: nearestSegmentIndex(rb.points, pairBest.b), s: nearestDistance(rb.points, pairBest.b) },
        });
      }
      for (const hit of points) pointHits.push({ routeIds: [ra.id, rb.id], ...hit });
      // Near-parallel only applies to routes with no shared geometry and no
      // point crossing: intersecting pairs already have a junction marker.
      if (intervals.length === 0 && !pairHasPointHit && Number.isFinite(pairBest.distance)) {
        minDistances.push({ routeIds: [ra.id, rb.id], ...pairBest });
      }
    }
  }

  const corridors = buildCorridors(routes, sharedIntervals, prefixes, tolerance);
  const pointIntersections = clusterPointIntersections(pointHits, tolerance);
  const bounds = computeBounds(routes);

  return {
    routes,
    bounds,
    corridors,
    pointIntersections,
    nearPairs: minDistances,
    pieces: buildPieces(routes, corridors, prefixes),
  };
}

function buildCorridors(routes, sharedIntervals, prefixes, tolerance) {
  // Nodes are snapped endpoints of shared segments; union-find groups connected
  // shared geometry into one corridor.
  const clusters = [];
  const uf = new UnionFind();
  const edges = [];
  const spansByCorridor = new Map(); // corridor root -> routeId -> [minS, maxS]
  const pointsById = new Map(routes.map((route) => [route.id, route.points]));

  for (const { routeIds, intervals } of sharedIntervals) {
    for (const interval of intervals) {
      const pa = pointsById.get(routeIds[0]);
      const pb = pointsById.get(routeIds[1]);
      const a0 = pointAtDistance(pa, interval.aStart).point;
      const a1 = pointAtDistance(pa, interval.aEnd).point;
      const b0 = pointAtDistance(pb, interval.bStart).point;
      const b1 = pointAtDistance(pb, interval.bEnd).point;
      const n0 = snapPoint(a0, clusters, tolerance);
      const n1 = snapPoint(a1, clusters, tolerance);
      snapPoint(b0, clusters, tolerance);
      snapPoint(b1, clusters, tolerance);
      uf.union(n0, n1);
      edges.push({ nodes: [n0, n1], routeIds: [...routeIds] });
    }
  }

  const corridorIndex = new Map();
  const corridorOf = (nodeId) => {
    const root = uf.find(nodeId);
    if (!corridorIndex.has(root)) {
      corridorIndex.set(root, corridorIndex.size);
    }
    return corridorIndex.get(root);
  };

  for (const edge of edges) {
    edge.corridorId = corridorOf(edge.nodes[0]);
    uf.union(edge.nodes[0], edge.nodes[1]);
    edge.corridorId = corridorOf(edge.nodes[0]);
  }

  // Per-corridor per-route spans in each route's own cumulative distance.
  for (const { routeIds, intervals } of sharedIntervals) {
    for (const interval of intervals) {
      const pa = pointsById.get(routeIds[0]);
      const pb = pointsById.get(routeIds[1]);
      const nodeA0 = snapPoint(pointAtDistance(pa, interval.aStart).point, clusters, tolerance);
      const cid = corridorOf(nodeA0);
      if (!spansByCorridor.has(cid)) spansByCorridor.set(cid, new Map());
      const spans = spansByCorridor.get(cid);
      for (const [routeId, s0, s1] of [
        [routeIds[0], interval.aStart, interval.aEnd],
        [routeIds[1], interval.bStart, interval.bEnd],
      ]) {
        if (!spans.has(routeId)) spans.set(routeId, [s0, s1]);
        const prev = spans.get(routeId);
        spans.set(routeId, [Math.min(prev[0], s0), Math.max(prev[1], s1)]);
      }
    }
  }

  // Build each corridor's centerline by chaining its edges.
  const corridors = [];
  for (const [cid, spans] of spansByCorridor) {
    const corridorEdges = edges.filter((edge) => edge.corridorId === cid);
    const centerline = chainEdges(corridorEdges, clusters);
    const routeIds = [...spans.keys()].sort();
    const laneCount = routeIds.length;
    const lanes = new Map();
    routeIds.forEach((routeId, index) => {
      lanes.set(routeId, index);
    });
    corridors.push({
      id: cid,
      routeIds,
      laneCount,
      lanes,
      spans,
      centerline,
      length: polylineLength(centerline),
    });
  }
  corridors.sort((a, b) => a.id - b.id);
  return corridors;
}

function chainEdges(corridorEdges, clusters) {
  const adjacency = new Map();
  const edgeKey = (edge) => edge.nodes.slice().sort((a, b) => a - b).join('|');
  const unique = new Map();
  for (const edge of corridorEdges) unique.set(edgeKey(edge), edge);
  for (const edge of unique.values()) {
    const [n0, n1] = edge.nodes;
    if (!adjacency.has(n0)) adjacency.set(n0, []);
    if (!adjacency.has(n1)) adjacency.set(n1, []);
    adjacency.get(n0).push(n1);
    adjacency.get(n1).push(n0);
  }
  const start = [...adjacency.keys()].find((node) => adjacency.get(node).length === 1)
    ?? [...adjacency.keys()][0];
  const ordered = [];
  const visited = new Set();
  let current = start;
  let previous = null;
  while (current !== undefined && !visited.has(current)) {
    visited.add(current);
    ordered.push(current);
    const next = (adjacency.get(current) || []).find((node) => node !== previous && !visited.has(node));
    previous = current;
    current = next;
  }
  // Branches/cycles: append any remaining nodes so no geometry is dropped.
  for (const node of adjacency.keys()) {
    if (!visited.has(node)) ordered.push(node);
  }
  return ordered.map((nodeId) => ({ ...clusters[nodeId].point }));
}

function clusterPointIntersections(pointHits, tolerance) {
  const clusters = [];
  for (const hit of pointHits) {
    let cluster = clusters.find((candidate) => distance(candidate.point, hit.point) <= tolerance);
    if (!cluster) {
      cluster = { point: { ...hit.point }, routeIds: new Set(), hits: [] };
      clusters.push(cluster);
    }
    hit.routeIds.forEach((id) => cluster.routeIds.add(id));
    cluster.hits.push(hit);
  }
  return clusters.map((cluster) => ({
    point: cluster.point,
    routeIds: [...cluster.routeIds].sort(),
  }));
}

function computeBounds(routes) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const route of routes) {
    for (const p of route.points) {
      minX = Math.min(minX, p.x);
      minY = Math.min(minY, p.y);
      maxX = Math.max(maxX, p.x);
      maxY = Math.max(maxY, p.y);
    }
  }
  return { minX, minY, maxX, maxY, width: maxX - minX, height: maxY - minY };
}

// Split every route into corridor pieces (parallel lanes) and free pieces.
// Free pieces adjacent to a corridor get a short taper back to the centerline.
function buildPieces(routes, corridors, prefixes) {
  const pieces = [];
  for (const route of routes) {
    const prefix = prefixes.get(route.id);
    const total = prefix[prefix.length - 1];
    const spans = [];
    for (const corridor of corridors) {
      const span = corridor.spans.get(route.id);
      if (span) spans.push({ corridor, start: span[0], end: span[1] });
    }
    spans.sort((a, b) => a.start - b.start);

    const boundaries = [0];
    for (const span of spans) boundaries.push(span.start, span.end);
    boundaries.push(total);
    const cuts = [...new Set(boundaries.map((v) => Math.round(v * 1e6) / 1e6))].sort((a, b) => a - b);

    for (let k = 0; k < cuts.length - 1; k += 1) {
      const start = cuts[k];
      const end = cuts[k + 1];
      if (end - start < 1e-6) continue;
      const span = spans.find((candidate) => start >= candidate.start - 1e-6 && end <= candidate.end + 1e-6);
      const points = samplePiecePoints(route.points, prefix, start, end);
      const piece = {
        routeId: route.id,
        corridorId: span ? span.corridor.id : null,
        lane: span ? span.corridor.lanes.get(route.id) : 0,
        laneCount: span ? span.corridor.laneCount : 1,
        start,
        end,
        points,
      };
      pieces.push(piece);
    }
  }
  return pieces;
}

// Resample a [start,end] parameter interval of a polyline into vertex points,
// inserting cut points that are not original vertices.
function samplePiecePoints(routePoints, prefix, start, end) {
  const result = [pointAtDistance(routePoints, start).point];
  for (let i = 1; i < prefix.length; i += 1) {
    if (prefix[i] > start + 1e-6 && prefix[i] < end - 1e-6) {
      result.push({ ...routePoints[i] });
    }
  }
  result.push(pointAtDistance(routePoints, end).point);
  return result;
}
