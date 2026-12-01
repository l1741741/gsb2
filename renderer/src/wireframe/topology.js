// Topology extraction for a triangle mesh: unique edges, their adjacent
// triangles and a geometric classification.
//
// The input should be welded (shared vertices) and consistently oriented
// outwards; `prepareMesh` in mesh.js does both. The pipeline calls this once
// per mesh because topology does not depend on the camera.
//
// Edge classes:
//   crease       two faces meet at a dihedral angle above the threshold
//   smooth       coplanar (or nearly coplanar) neighbours, i.e. the diagonal
//                that a triangulator inserted inside a flat face
//   boundary     only one adjacent face (open mesh / mesh defect)
//   non-manifold more than two adjacent faces
//
// The camera-dependent split into "silhouette" versus "visible crease" happens
// in visibility.js, because that depends on which faces are front-facing.

import { MeshError, meshBounds } from './mesh.js';
import { cross, dot, normalize, sub } from './vec.js';

export const DEFAULT_CREASE_ANGLE_DEG = 20;

export function creaseCosine(angleDeg) {
  if (!Number.isFinite(angleDeg) || angleDeg < 0 || angleDeg >= 180) {
    throw new MeshError('crease angle must be in [0, 180) degrees');
  }
  return Math.cos((angleDeg * Math.PI) / 180);
}

export function buildTopology(mesh, { creaseAngleDeg = DEFAULT_CREASE_ANGLE_DEG } = {}) {
  const cosThreshold = creaseCosine(creaseAngleDeg);
  if (!mesh || !Array.isArray(mesh.positions) || !Array.isArray(mesh.triangles)) {
    throw new MeshError('buildTopology needs a mesh');
  }

  const triangles = [];
  mesh.triangles.forEach((tri, sourceIndex) => {
    const [ia, ib, ic] = tri.indices;
    const a = mesh.positions[ia];
    const b = mesh.positions[ib];
    const c = mesh.positions[ic];
    if (!a || !b || !c) throw new MeshError(`triangle ${sourceIndex} references a missing vertex`);
    const normal = normalize(cross(sub(b, a), sub(c, a)));
    if (!normal) return; // zero-area: drop, it contributes no edges
    triangles.push({ index: triangles.length, indices: [ia, ib, ic], normal, group: tri.group ?? 'default' });
  });
  if (triangles.length === 0) throw new MeshError('mesh has no usable triangles');

  const edgeMap = new Map();
  const edges = [];
  for (const tri of triangles) {
    for (let k = 0; k < 3; k += 1) {
      const i = tri.indices[k];
      const j = tri.indices[(k + 1) % 3];
      const a = Math.min(i, j);
      const b = Math.max(i, j);
      const key = `${a}:${b}`;
      let edge = edgeMap.get(key);
      if (!edge) {
        edge = { index: edges.length, a, b, faces: [], kind: null, planar: false };
        edgeMap.set(key, edge);
        edges.push(edge);
      }
      if (!edge.faces.includes(tri.index)) edge.faces.push(tri.index);
    }
  }

  for (const edge of edges) {
    if (edge.faces.length === 1) {
      edge.kind = 'boundary';
      edge.planar = false;
    } else if (edge.faces.length > 2) {
      edge.kind = 'non-manifold';
      edge.planar = false;
    } else {
      const n1 = triangles[edge.faces[0]].normal;
      const n2 = triangles[edge.faces[1]].normal;
      edge.planar = dot(n1, n2) >= cosThreshold;
      edge.kind = edge.planar ? 'smooth' : 'crease';
    }
  }

  const bounds = meshBounds(mesh);
  return {
    positions: mesh.positions,
    triangles,
    edges,
    creaseAngleDeg,
    cosThreshold,
    modelDiagonal: bounds.diagonal,
    bounds,
  };
}
