// Triangle mesh data structure plus static edge classification.
//
// A mesh is:
//   {
//     positions: Float32Array (x,y,z triplets),
//     faces: Array<[a, b, c]> vertex indices, oriented outward,
//     faceNormals: Array<[x,y,z]> unit normals (zero vector for degenerate faces),
//     validFace: Uint8Array, 1 when the triangle has positive area,
//     edges: Array<edge>, see buildEdges,
//     bounds: { min, max, size } from geom.boundingBox,
//   }

import { boundingBox, cross, dot, normalize, sub } from './geom.js';

// Angle above which an edge shared by two faces counts as a hard crease.
export const DEFAULT_CREASE_ANGLE = (20 * Math.PI) / 180;

// Face normals that are nearly parallel are treated as coplanar.
export const COPLANAR_EPS = 1e-6;

export function edgeKey(a, b) {
  return a < b ? a * 0x100000000 + b : b * 0x100000000 + a;
}

function faceNormal(positions, a, b, c) {
  const va = [positions[a * 3], positions[a * 3 + 1], positions[a * 3 + 2]];
  const vb = [positions[b * 3], positions[b * 3 + 1], positions[b * 3 + 2]];
  const vc = [positions[c * 3], positions[c * 3 + 1], positions[c * 3 + 2]];
  return normalize(cross(sub(vb, va), sub(vc, va)));
}

// positions: plain array or Float32Array of xyz triplets;
// faces: iterable of index triples (or larger polygons for buildMeshFromPolygons).
export function buildMesh(positions, faces) {
  const pos = positions instanceof Float32Array ? positions : Float32Array.from(positions);
  const triangles = [];
  for (const face of faces) {
    if (face.length === 3) {
      triangles.push([face[0], face[1], face[2]]);
    } else {
      // Fan triangulation for simple convex polygons (OBJ n-gon fallback).
      for (let i = 1; i + 1 < face.length; i++) {
        triangles.push([face[0], face[i], face[i + 1]]);
      }
    }
  }

  const vertexCount = pos.length / 3;
  const faceNormals = [];
  const validFace = new Uint8Array(triangles.length);
  for (let fi = 0; fi < triangles.length; fi++) {
    const [a, b, c] = triangles[fi];
    for (const idx of [a, b, c]) {
      if (!Number.isInteger(idx) || idx < 0 || idx >= vertexCount) {
        throw new RangeError(`face ${fi} references vertex ${idx}, but the mesh has ${vertexCount} vertices`);
      }
    }
    const n = faceNormal(pos, a, b, c);
    faceNormals.push(n);
    validFace[fi] = n.some((v) => v !== 0) ? 1 : 0;
  }

  const points = [];
  for (let i = 0; i < vertexCount; i++) points.push([pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]]);

  const mesh = {
    positions: pos,
    faces: triangles,
    faceNormals,
    validFace,
    edges: [],
    bounds: boundingBox(points),
  };
  mesh.edges = buildEdges(mesh, DEFAULT_CREASE_ANGLE);
  return mesh;
}

// Reclassify edges with a different crease threshold (radians).
export function classifyEdges(mesh, creaseAngle = DEFAULT_CREASE_ANGLE) {
  mesh.edges = buildEdges(mesh, creaseAngle);
  return mesh.edges;
}

// Edge kinds:
//   'outline' — boundary or non-manifold edge, always drawn as a hard line
//   'crease'  — manifold edge whose adjacent faces form a dihedral angle >= threshold
//   'smooth'  — manifold curved-surface edge with a small but nonzero dihedral
//   'flat'    — coplanar in-face triangulation line (dihedral ~ 0), hidden by default
//
// Each edge: { a, b, key, kind, faces: [faceIndex...], dihedral }
export function buildEdges(mesh, creaseAngle = DEFAULT_CREASE_ANGLE) {
  const { faces, faceNormals, validFace } = mesh;
  const map = new Map();

  for (let fi = 0; fi < faces.length; fi++) {
    if (!validFace[fi]) continue;
    const [a, b, c] = faces[fi];
    const entries = [[a, b], [b, c], [c, a]];
    for (const [u, v] of entries) {
      const key = edgeKey(u, v);
      let edge = map.get(key);
      if (!edge) {
        edge = { a: Math.min(u, v), b: Math.max(u, v), key, faces: [] };
        map.set(key, edge);
      }
      edge.faces.push(fi);
    }
  }

  const cosCrease = Math.cos(creaseAngle);
  const edges = [];
  for (const edge of map.values()) {
    let kind;
    let dihedral = 0;
    if (edge.faces.length !== 2) {
      // Boundary of an open mesh, or a non-manifold seam: treat as outline.
      kind = 'outline';
    } else {
      const [f1, f2] = edge.faces;
      const n1 = faceNormals[f1];
      const n2 = faceNormals[f2];
      const cosAngle = dot(n1, n2);
      dihedral = Math.acos(Math.max(-1, Math.min(1, cosAngle)));
      if (1 - cosAngle <= COPLANAR_EPS) {
        kind = 'flat';
      } else if (cosAngle <= cosCrease) {
        kind = 'crease';
      } else {
        kind = 'smooth';
      }
    }
    edges.push({ ...edge, kind, dihedral });
  }
  return edges;
}

// Weld vertices whose positions coincide (quantized grid key). This is what
// makes coplanar cap triangles share 'flat' edges instead of two outlines.
export function weldPositions(rawPositions, precision = 6) {
  const quant = 10 ** precision;
  const remap = new Map();
  const out = [];
  const indices = [];
  const vertexCount = rawPositions.length / 3;
  for (let i = 0; i < vertexCount; i++) {
    const x = rawPositions[i * 3];
    const y = rawPositions[i * 3 + 1];
    const z = rawPositions[i * 3 + 2];
    const key = `${Math.round(x * quant)},${Math.round(y * quant)},${Math.round(z * quant)}`;
    let idx = remap.get(key);
    if (idx === undefined) {
      idx = out.length / 3;
      remap.set(key, idx);
      out.push(x, y, z);
    }
    indices.push(idx);
  }
  return { positions: out, indices };
}

// Build a mesh from already-indexed polygons, welding coincident vertices first.
export function buildMeshFromPolygons(rawPositions, polygons, { weld = true, creaseAngle } = {}) {
  let positions = Array.from(rawPositions);
  let polygonsOut = polygons;
  if (weld) {
    const { positions: welded, indices } = weldPositions(positions);
    positions = welded;
    polygonsOut = polygons.map((poly) => poly.map((idx) => indices[idx]));
  }
  const mesh = buildMesh(positions, polygonsOut);
  if (creaseAngle !== undefined) classifyEdges(mesh, creaseAngle);
  return mesh;
}
