// Procedural triangle meshes and feature-edge extraction.
//
// A mesh is { positions: Float32Array, indices: Uint32Array, edges: number[][] }.
// `edges` holds *feature edges* only: boundary edges plus crease edges whose
// dihedral angle exceeds the threshold. Coplanar triangulation edges inside a
// face are deliberately excluded, so a cylinder's cap fans and an L profile's
// ear-clipping diagonals never show up in the outline.

import { triangulatePolygon } from './polygon.js';
import { averagePoints } from './math.js';

const CREASE_DEGREES = 35;

export function buildBox(width, height, depth) {
  const x = width / 2;
  const y = height / 2;
  const z = depth / 2;
  const positions = new Float32Array([
    -x, -y, -z,   x, -y, -z,   x,  y, -z,  -x,  y, -z,
    -x, -y,  z,   x, -y,  z,   x,  y,  z,  -x,  y,  z,
  ]);
  const indices = Uint32Array.from([
    0, 3, 2, 0, 2, 1,       // front  (-z)
    4, 5, 6, 4, 6, 7,       // back   (+z)
    3, 7, 6, 3, 6, 2,       // top    (+y)
    0, 1, 5, 0, 5, 4,       // bottom (-y)
    1, 2, 6, 1, 6, 5,       // right  (+x)
    0, 4, 7, 0, 7, 3,       // left   (-x)
  ]);
  return finalizeMesh(positions, indices);
}

export function buildCylinder(radius, height, segments = 24) {
  if (segments < 3) throw new RangeError('cylinder needs at least 3 segments');
  const positions = [];
  const indices = [];
  const topCenter = 2 * segments;
  const bottomCenter = topCenter + 1;

  for (let i = 0; i < segments; i += 1) {
    const angle = (i / segments) * Math.PI * 2;
    const cx = Math.cos(angle) * radius;
    const cz = Math.sin(angle) * radius;
    positions.push(cx, height / 2, cz);
    positions.push(cx, -height / 2, cz);
  }
  positions.push(0, height / 2, 0);
  positions.push(0, -height / 2, 0);

  // Vertices are pushed per angle as (top, bottom), so for angle i:
  // top ring vertex = 2i (+y), bottom ring vertex = 2i + 1 (-y).
  const top = (i) => 2 * i;
  const bottom = (i) => 2 * i + 1;

  for (let i = 0; i < segments; i += 1) {
    const j = (i + 1) % segments;
    // Side wall: both triangles wind so their normals point radially outward.
    indices.push(top(i), bottom(i), bottom(j));
    indices.push(top(i), bottom(j), top(j));
    // Top cap normal +y, bottom cap normal -y.
    indices.push(topCenter, top(j), top(i));
    indices.push(bottomCenter, bottom(i), bottom(j));
  }
  return finalizeMesh(Float32Array.from(positions), Uint32Array.from(indices));
}

// `profile` is a simple CCW polygon in the XY plane; the prism extrudes along Z.
export function buildExtrudedPolygon(profile, depth) {
  if (!Array.isArray(profile) || profile.length < 3) {
    throw new RangeError('profile must contain at least three [x, y] points');
  }
  const count = profile.length;
  const xs = profile.map((p) => p[0]);
  const ys = profile.map((p) => p[1]);
  const centerX = (Math.min(...xs) + Math.max(...xs)) / 2;
  const centerY = (Math.min(...ys) + Math.max(...ys)) / 2;
  const halfDepth = depth / 2;

  const positions = [];
  for (const [px, py] of profile) {
    positions.push(px - centerX, py - centerY, halfDepth);   // top cap vertex i
  }
  for (const [px, py] of profile) {
    positions.push(px - centerX, py - centerY, -halfDepth);  // bottom cap vertex n+i
  }

  const caps = triangulatePolygon(profile);
  const indices = [];
  for (const [a, b, c] of caps) {
    indices.push(a, b, c);                       // top, CCW -> +z normal
    indices.push(count + a, count + c, count + b); // bottom, reversed -> -z
  }
  for (let i = 0; i < count; i += 1) {
    const j = (i + 1) % count;
    indices.push(i, count + i, count + j); // side wall, outward winding
    indices.push(i, count + j, j);
  }
  return finalizeMesh(Float32Array.from(positions), Uint32Array.from(indices));
}

export function buildLPrism(width, height, thickness, depth) {
  // CCW L profile: horizontal foot + vertical bar sharing the lower-left cell.
  const profile = [
    [0, 0],
    [width, 0],
    [width, thickness],
    [thickness, thickness],
    [thickness, height],
    [0, height],
  ];
  return buildExtrudedPolygon(profile, depth);
}

// Expand each feature edge into a camera-facing quad strip. Per-vertex data:
// [endpointA.xyz (3), endpointB.xyz (3), side (+/-1), t (0 at A, 1 at B)]
// The vertex shader offsets in clip space, so width stays in interface pixels.
export function buildEdgeGeometry(mesh) {
  const stride = 8;
  const vertices = new Float32Array(mesh.edges.length * 4 * stride);
  const indices = new Uint32Array(mesh.edges.length * 6);
  let vertexOffset = 0;
  let indexOffset = 0;

  for (const [a, b] of mesh.edges) {
    const ax = mesh.positions[a * 3];
    const ay = mesh.positions[a * 3 + 1];
    const az = mesh.positions[a * 3 + 2];
    const bx = mesh.positions[b * 3];
    const by = mesh.positions[b * 3 + 1];
    const bz = mesh.positions[b * 3 + 2];
    const corners = [
      [ax, ay, az, bx, by, bz, -1, 0],
      [ax, ay, az, bx, by, bz, 1, 0],
      [ax, ay, az, bx, by, bz, -1, 1],
      [ax, ay, az, bx, by, bz, 1, 1],
    ];
    for (const corner of corners) {
      vertices.set(corner, vertexOffset);
      vertexOffset += stride;
    }
    const base = (vertexOffset - 4 * stride) / stride;
    indices.set([base, base + 1, base + 2, base + 1, base + 3, base + 2], indexOffset);
    indexOffset += 6;
  }
  return { vertices, indices, stride };
}

export function meshCenter(mesh) {
  const points = [];
  for (let i = 0; i < mesh.positions.length; i += 3) {
    points.push([mesh.positions[i], mesh.positions[i + 1], mesh.positions[i + 2]]);
  }
  return averagePoints(points);
}

function finalizeMesh(positions, indices) {
  return { positions, indices, edges: extractFeatureEdges(positions, indices, CREASE_DEGREES) };
}

export function extractFeatureEdges(positions, indices, thresholdDegrees) {
  const cosThreshold = Math.cos((thresholdDegrees * Math.PI) / 180);
  const edgeFaces = new Map();

  const faceOf = (a, b, c) => ({ a, b, c, normal: faceNormal(positions, a, b, c) });
  const register = (a, b, face) => {
    const key = a < b ? `${a}_${b}` : `${b}_${a}`;
    let record = edgeFaces.get(key);
    if (!record) {
      record = a < b ? { a, b, faces: [] } : { a: b, b: a, faces: [] };
      edgeFaces.set(key, record);
    }
    record.faces.push(face);
  };

  for (let i = 0; i < indices.length; i += 3) {
    const [a, b, c] = [indices[i], indices[i + 1], indices[i + 2]];
    const face = faceOf(a, b, c);
    register(a, b, face);
    register(b, c, face);
    register(c, a, face);
  }

  const edges = [];
  for (const record of edgeFaces.values()) {
    // A boundary edge (one incident face) is always a feature edge. For
    // interior edges, fan triangulation can share one edge across several
    // coplanar triangles: it disappears only when *every* pair of incident
    // faces stays below the crease angle.
    if (record.faces.length === 1 || record.faces.some((face, index) => {
      if (index === 0) return false;
      return isCrease(record.faces[0].normal, face.normal, cosThreshold);
    })) {
      edges.push([record.a, record.b]);
    }
  }
  edges.sort((p, q) => p[0] - q[0] || p[1] - q[1]);
  return edges;
}

function faceNormal(positions, a, b, c) {
  const ux = positions[b * 3] - positions[a * 3];
  const uy = positions[b * 3 + 1] - positions[a * 3 + 1];
  const uz = positions[b * 3 + 2] - positions[a * 3 + 2];
  const vx = positions[c * 3] - positions[a * 3];
  const vy = positions[c * 3 + 1] - positions[a * 3 + 1];
  const vz = positions[c * 3 + 2] - positions[a * 3 + 2];
  const nx = uy * vz - uz * vy;
  const ny = uz * vx - ux * vz;
  const nz = ux * vy - uy * vx;
  const length = Math.hypot(nx, ny, nz) || 1;
  return [nx / length, ny / length, nz / length];
}

function isCrease(first, second, cosThreshold) {
  const dot = first[0] * second[0] + first[1] * second[1] + first[2] * second[2];
  return dot < cosThreshold;
}
