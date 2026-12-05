// Mesh preparation:
//   1. weld coincident vertex positions under an explicit tolerance,
//   2. split raw faces into triangles on welded indices,
//   3. report duplicate faces, zero-area faces and non-manifold edges,
//   4. leave a triangle soup with raw face references for plate grouping.
//
// Vertex numbers in the file never decide geometry equivalence: welding is
// purely positional. Two plates that touch exactly but use distinct vertex
// indices therefore produce the same result when the tolerance can weld them.

import { cross, normalize, sub, triangleArea } from './vec.js';

export class AnalysisError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AnalysisError';
  }
}

/**
 * Weld positions. With tolerance 0 only exactly equal coordinates weld.
 * @returns {{ map: Int32Array, count: number, positions: number[][], members: number[][] }}
 */
export function weldVertices(positions, tolerance) {
  const n = positions.length;
  const parent = new Int32Array(n);
  const size = new Int32Array(n);
  for (let i = 0; i < n; i += 1) {
    parent[i] = i;
    size[i] = 1;
  }

  const find = (start) => {
    let root = start;
    while (parent[root] !== root) root = parent[root];
    while (parent[start] !== root) {
      const next = parent[start];
      parent[start] = root;
      start = next;
    }
    return root;
  };
  const union = (a, b) => {
    let ra = find(a);
    let rb = find(b);
    if (ra === rb) return;
    if (size[ra] < size[rb]) [ra, rb] = [rb, ra];
    parent[rb] = ra;
    size[ra] += size[rb];
  };

  if (tolerance > 0) {
    const cell = tolerance;
    const buckets = new Map();
    const cellOf = (value) => Math.floor(value / cell);
    for (let i = 0; i < n; i += 1) {
      const p = positions[i];
      const cx = cellOf(p[0]);
      const cy = cellOf(p[1]);
      const cz = cellOf(p[2]);
      for (let dx = -1; dx <= 1; dx += 1) {
        for (let dy = -1; dy <= 1; dy += 1) {
          for (let dz = -1; dz <= 1; dz += 1) {
            const bucket = buckets.get(`${cx + dx},${cy + dy},${cz + dz}`);
            if (!bucket) continue;
            for (const other of bucket) {
              const q = positions[other];
              if (Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]) <= tolerance) union(i, other);
            }
          }
        }
      }
      const key = `${cx},${cy},${cz}`;
      let bucket = buckets.get(key);
      if (!bucket) {
        bucket = [];
        buckets.set(key, bucket);
      }
      bucket.push(i);
    }
  } else {
    const buckets = new Map();
    for (let i = 0; i < n; i += 1) {
      const p = positions[i];
      const key = `${canonical(p[0])},${canonical(p[1])},${canonical(p[2])}`;
      const first = buckets.get(key);
      if (first === undefined) buckets.set(key, i);
      else union(first, i);
    }
  }

  const rootToWeld = new Map();
  const map = new Int32Array(n);
  const members = [];
  for (let i = 0; i < n; i += 1) {
    const root = find(i);
    let weld = rootToWeld.get(root);
    if (weld === undefined) {
      weld = members.length;
      rootToWeld.set(root, weld);
      members.push([]);
    }
    map[i] = weld;
    members[weld].push(i);
  }
  const positionsOut = members.map((list) => {
    let x = 0;
    let y = 0;
    let z = 0;
    for (const index of list) {
      x += positions[index][0];
      y += positions[index][1];
      z += positions[index][2];
    }
    const s = 1 / list.length;
    return [x * s, y * s, z * s];
  });
  return { map, count: positionsOut.length, positions: positionsOut, members };
}

function canonical(value) {
  return Object.is(value, -0) ? '0' : String(value);
}

/** Area-weighted unit normal of a polygon ring on welded positions. */
export function faceNormal(positions, ring) {
  let nx = 0;
  let ny = 0;
  let nz = 0;
  for (let i = 0; i < ring.length; i += 1) {
    const a = positions[ring[i]];
    const b = positions[ring[(i + 1) % ring.length]];
    nx += (a[1] - b[1]) * (a[2] + b[2]);
    ny += (a[2] - b[2]) * (a[0] + b[0]);
    nz += (a[0] - b[0]) * (a[1] + b[1]);
  }
  return normalize([nx, ny, nz]);
}

export function triangleNormalUnit(positions, triangle) {
  const [a, b, c] = triangle.map((index) => positions[index]);
  return normalize(cross(sub(b, a), sub(c, a)));
}

/**
 * @param {object} parsed output of parseObj
 * @param {{tolerance:number}} options
 */
export function prepareMesh(parsed, { tolerance }) {
  if (!Number.isFinite(tolerance) || tolerance < 0) {
    throw new AnalysisError('tolerance must be a non-negative finite number');
  }
  const weld = weldVertices(parsed.positions, tolerance);
  const faces = [];
  const triangles = [];
  const issues = [];
  const zeroAreaFaces = [];
  const droppedTriangles = [];

  let extent = 1;
  for (const p of weld.positions) extent = Math.max(extent, Math.abs(p[0]), Math.abs(p[1]), Math.abs(p[2]));
  const areaFloor = (extent * 1e-10) ** 2;
  const weldFloor = tolerance > 0 ? tolerance * tolerance : 0;
  const degenerateArea = Math.max(areaFloor, weldFloor);

  for (const raw of parsed.faces) {
    const ring = dedupeRing(raw.vertexIndices.map((index) => weld.map[index]));
    const face = {
      index: faces.length,
      rawNumber: raw.index + 1,
      group: raw.group,
      welded: ring,
      triangleIndices: [],
      area: 0,
      duplicateOf: null,
      zeroArea: true,
      hasDroppedTriangle: false,
    };
    faces.push(face);
    if (ring.length < 3) {
      zeroAreaFaces.push(face.rawNumber);
      continue;
    }
    // Concave polygons cannot be fan-triangulated reliably. Project the ring
    // onto its best plane and ear-clip it; a convex ring reduces to the same
    // fan, while a concave one keeps real triangles instead of crossing them.
    const normal = faceNormal(weld.positions, ring);
    const planar = normal ? projectRing(weld.positions, ring, normal) : ring.map((index) => weld.positions[index]);
    const pieces = planar ? earClip(planar) : null;
    if (!pieces) {
      zeroAreaFaces.push(face.rawNumber);
      continue;
    }
    for (const piece of pieces) {
      const tri = [ring[piece[0]], ring[piece[1]], ring[piece[2]]];
      if (tri[0] === tri[1] || tri[1] === tri[2] || tri[2] === tri[0]) continue;
      const [p0, p1, p2] = tri.map((index) => weld.positions[index]);
      const area = triangleArea(p0, p1, p2);
      if (area <= degenerateArea) {
        face.hasDroppedTriangle = true;
        droppedTriangles.push(face.rawNumber);
        continue;
      }
      const triangleIndex = triangles.length;
      triangles.push({
        index: triangleIndex,
        face,
        rawNumber: face.rawNumber,
        vertices: tri,
        area,
        active: true,
      });
      face.triangleIndices.push(triangleIndex);
      face.area += area;
      face.zeroArea = false;
    }
    if (face.zeroArea) zeroAreaFaces.push(face.rawNumber);
  }

  if (zeroAreaFaces.length > 0) {
    issues.push({
      type: 'zero-area',
      faces: [...zeroAreaFaces].sort((a, b) => a - b),
      detail: '顶点在容差内合并后不足三个不同顶点，或所有三角片面积为 0',
      resolution: '跳过这些面，不参与成板',
    });
  }
  if (droppedTriangles.length > 0) {
    issues.push({
      type: 'zero-area-triangle',
      faces: [...new Set(droppedTriangles)].sort((a, b) => a - b),
      detail: '面中存在零面积三角片，已剔除该三角片',
      resolution: '保留同面其余三角片并参与成板',
    });
  }

  // Duplicate triangles: identical welded vertex set, regardless of winding or
  // starting vertex. A duplicate raw face is a face all of whose triangles are
  // duplicates of earlier faces; it is reported by raw face number.
  const byVertexSet = new Map();
  const duplicateFaceGroups = new Map();
  for (const triangle of triangles) {
    if (!triangle.active) continue;
    const key = [...triangle.vertices].sort((a, b) => a - b).join(',');
    const kept = byVertexSet.get(key);
    if (kept === undefined) {
      byVertexSet.set(key, triangle);
    } else {
      triangle.active = false;
      triangle.duplicateOf = kept;
    }
  }

  for (const face of faces) {
    if (face.zeroArea) continue;
    const activeTriangles = face.triangleIndices.map((index) => triangles[index]);
    const surviving = activeTriangles.filter((triangle) => triangle.active);
    if (surviving.length > 0) continue;
    // All triangles duplicated: map this face to the earliest face that kept them.
    const keptFaces = activeTriangles.map((triangle) => triangle.duplicateOf.face);
    const kept = keptFaces.reduce((min, current) => (current.rawNumber < min.rawNumber ? current : min));
    face.duplicateOf = kept;
    face.active = false;
    let group = duplicateFaceGroups.get(kept);
    if (!group) {
      group = [];
      duplicateFaceGroups.set(kept, group);
    }
    group.push(face);
  }
  for (const face of faces) {
    if (face.zeroArea || face.duplicateOf) face.active = false;
    else face.active = true;
  }

  const duplicateIssues = [];
  for (const [kept, duplicates] of [...duplicateFaceGroups.entries()].sort((a, b) => a[0].rawNumber - b[0].rawNumber)) {
    duplicateIssues.push({
      type: 'duplicate-face',
      faces: [kept.rawNumber, ...duplicates.map((face) => face.rawNumber)].sort((a, b) => a - b),
      detail: '多个面使用同一组顶点（同面重复）',
      resolution: `保留面 ${kept.rawNumber}，跳过面 ${duplicates.map((face) => face.rawNumber).join('、')}`,
    });
  }
  issues.push(...duplicateIssues);

  const activeTriangles = triangles.filter((triangle) => triangle.active);
  if (activeTriangles.length === 0) {
    throw new AnalysisError('no usable triangles after cleaning');
  }

  // Edge incidence over active triangles.
  const edges = new Map();
  for (const triangle of activeTriangles) {
    const [a, b, c] = triangle.vertices;
    for (const [u, v] of [[a, b], [b, c], [c, a]]) {
      const key = u < v ? `${u},${v}` : `${v},${u}`;
      let edge = edges.get(key);
      if (!edge) {
        edge = { a: Math.min(u, v), b: Math.max(u, v), triangles: [], directions: new Map() };
        edges.set(key, edge);
      }
      edge.triangles.push(triangle);
      const direction = u < v ? 'forward' : 'reverse';
      const list = edge.directions.get(triangle) ?? [];
      list.push(direction);
      edge.directions.set(triangle, list);
    }
  }

  const nonManifold = [];
  const windingConflicts = [];
  for (const edge of edges.values()) {
    if (edge.triangles.length > 2) {
      edge.nonManifold = true;
      edge.conflict = false;
      nonManifold.push(edge);
      continue;
    }
    if (edge.triangles.length === 1) continue;
    const [t0, t1] = edge.triangles;
    const d0 = edge.directions.get(t0);
    const d1 = edge.directions.get(t1);
    if (d0.length > 1 || d1.length > 1 || d0[0] === d1[0]) {
      edge.conflict = true;
      windingConflicts.push({ edge, triangles: [t0, t1] });
    }
  }

  if (nonManifold.length > 0) {
    issues.push({
      type: 'non-manifold-edge',
      faces: faceNumbersOf(nonManifold.flatMap((edge) => edge.triangles)),
      edges: nonManifold.map((edge) => ({
        vertices: [edge.a, edge.b],
        faceNumbers: faceNumbersOf(edge.triangles),
      })),
      detail: '一条边被三块或更多三角面共享',
      resolution: '不跨该边合并；相关三角片沿其余流形边各自成板，无法成板的跳过',
    });
  }
  if (windingConflicts.length > 0) {
    const involved = new Set(windingConflicts.flatMap((item) => item.triangles));
    issues.push({
      type: 'inconsistent-winding',
      faces: faceNumbersOf([...involved]),
      detail: '相邻三角片沿共享边同向绕行，无法建立一致朝向',
      resolution: '不跨该边合并；包含该边的板件跳过',
    });
  }

  return {
    weld,
    faces,
    triangles,
    activeTriangles,
    edges,
    nonManifold,
    windingConflicts,
    issues,
    stats: {
      rawFaceCount: parsed.faces.length,
      weldedVertexCount: weld.count,
      triangleCount: triangles.length,
      activeTriangleCount: activeTriangles.length,
      zeroAreaFaceCount: new Set(zeroAreaFaces).size,
      duplicateFaceCount: duplicateFaceGroups.size > 0
        ? [...duplicateFaceGroups.values()].reduce((sum, list) => sum + list.length, 0)
        : 0,
      nonManifoldEdgeCount: nonManifold.length,
      windingConflictEdgeCount: windingConflicts.length,
    },
  };
}

export function faceNumbersOf(triangles) {
  return [...new Set(triangles.map((triangle) => triangle.rawNumber))].sort((a, b) => a - b);
}

/**
 * Project a 3D ring onto its best plane and return 2D coordinates plus a
 * consistent winding (counter-clockwise in the projected plane).
 */
function projectRing(positions, ring, normal) {
  const origin = positions[ring[0]];
  const u = normalize(sub(positions[ring[1]], origin));
  if (!u) return null;
  const v = normalize(cross(normal, u));
  if (!v) return null;
  const points = ring.map((index) => {
    const d = sub(positions[index], origin);
    return [d[0] * u[0] + d[1] * u[1] + d[2] * u[2], d[0] * v[0] + d[1] * v[1] + d[2] * v[2]];
  });
  return { points, u, v, origin };
}

/**
 * Ear clipping on a (possibly concave) simple polygon. Returns triangle
 * indices into the ring, or null when the polygon is not simple.
 */
function earClip(projected) {
  const { points } = projected;
  let ringIndices = points.map((_, index) => index);
  if (signedArea2D(points) < 0) ringIndices.reverse();
  const triangles = [];
  let guard = 0;
  while (ringIndices.length > 3 && guard < points.length * points.length) {
    guard += 1;
    let clipped = false;
    for (let i = 0; i < ringIndices.length; i += 1) {
      const previous = ringIndices[(i - 1 + ringIndices.length) % ringIndices.length];
      const current = ringIndices[i];
      const next = ringIndices[(i + 1) % ringIndices.length];
      if (!isEar(points, ringIndices, previous, current, next)) continue;
      triangles.push([previous, current, next]);
      ringIndices = ringIndices.filter((index) => index !== current);
      clipped = true;
      break;
    }
    if (!clipped) return null; // not a simple polygon
  }
  if (ringIndices.length !== 3) return null;
  triangles.push([...ringIndices]);
  return triangles;
}

function isEar(points, ringIndices, previous, current, next) {
  const a = points[previous];
  const b = points[current];
  const c = points[next];
  const cross = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  if (cross <= 1e-12) return false; // reflex or collinear vertex
  for (const index of ringIndices) {
    if (index === previous || index === current || index === next) continue;
    if (pointInTriangle2D(points[index], a, b, c)) return false;
  }
  return true;
}

function pointInTriangle2D(point, a, b, c) {
  const sign = (p1, p2, p3) => (p1[0] - p3[0]) * (p2[1] - p3[1]) - (p2[0] - p3[0]) * (p1[1] - p3[1]);
  const d1 = sign(point, a, b);
  const d2 = sign(point, b, c);
  const d3 = sign(point, c, a);
  const hasNegative = d1 < -1e-12 || d2 < -1e-12 || d3 < -1e-12;
  const hasPositive = d1 > 1e-12 || d2 > 1e-12 || d3 > 1e-12;
  return !(hasNegative && hasPositive);
}

function signedArea2D(points) {
  let sum = 0;
  for (let i = 0; i < points.length; i += 1) {
    const [x0, y0] = points[i];
    const [x1, y1] = points[(i + 1) % points.length];
    sum += x0 * y1 - x1 * y0;
  }
  return sum / 2;
}

function dedupeRing(indices) {
  const ring = [];
  for (const index of indices) {
    if (ring.length === 0 || ring[ring.length - 1] !== index) ring.push(index);
  }
  while (ring.length > 1 && ring[0] === ring[ring.length - 1]) ring.pop();
  return ring;
}
