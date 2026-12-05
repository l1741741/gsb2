// Per-corner tangent frames. Faces that share a spatial vertex but differ in
// UV island or mirror handedness accumulate into separate buckets (the bucket
// key includes position, uv, normal AND the sign of the UV determinant), so
// each mirrored side keeps its own correct tangent space.

import * as v from './vec3.js';

export function faceGeometricNormal(mesh, face) {
  const pts = face.corners.map((c) => mesh.positions[c.p]);
  if (pts.some((p) => !v.isFiniteVec(p))) return [0, 0, 1];
  return v.normalize(v.cross(v.sub(pts[1], pts[0]), v.sub(pts[2], pts[0])));
}

// Raw tangent/bitangent of one triangle from its UVs, or null when the UVs
// cannot define a direction (missing, non-finite, or zero UV area).
export function faceTangentSpace(mesh, face, uvEpsilon = 1e-12) {
  const pIdx = face.corners.map((c) => c.p);
  const tIdx = face.corners.map((c) => c.t);
  if (pIdx.some((i) => i < 0 || i >= mesh.positions.length)) return null;
  if (tIdx.some((i) => i < 0 || i >= mesh.uvs.length)) return null;
  const [p0, p1, p2] = pIdx.map((i) => mesh.positions[i]);
  const [uv0, uv1, uv2] = tIdx.map((i) => mesh.uvs[i]);
  if (![p0, p1, p2].every(v.isFiniteVec)) return null;
  if (![uv0, uv1, uv2].every((uv) => Array.isArray(uv) && uv.every(Number.isFinite))) return null;

  const e1 = v.sub(p1, p0);
  const e2 = v.sub(p2, p0);
  const du1 = uv1[0] - uv0[0];
  const dv1 = uv1[1] - uv0[1];
  const du2 = uv2[0] - uv0[0];
  const dv2 = uv2[1] - uv0[1];
  const det = du1 * dv2 - du2 * dv1;
  if (!Number.isFinite(det) || Math.abs(det) <= uvEpsilon) return null;

  const r = 1 / det;
  const T = v.scale(v.sub(v.scale(e1, dv2), v.scale(e2, dv1)), r);
  const B = v.scale(v.sub(v.scale(e2, du1), v.scale(e1, du2)), r);
  return { T, B, handedness: det < 0 ? -1 : 1, uvArea2: det };
}

function cornerNormal(mesh, face, corner) {
  const ni = corner.n;
  if (ni >= 0 && ni < mesh.normals.length) {
    const n = mesh.normals[ni];
    if (v.isFiniteVec(n) && v.length(n) > 1e-6) return v.normalize(n);
  }
  return faceGeometricNormal(mesh, face);
}

// Gram-Schmidt orthonormalization of an accumulated tangent against the
// shading normal; the bitangent sign comes from the accumulated bitangent.
export function orthonormalFrame(N, Tsum, Bsum) {
  const n = v.normalize(N);
  let t = v.sub(Tsum, v.scale(n, v.dot(n, Tsum)));
  if (v.length(t) < 1e-8) {
    t = Math.abs(n[0]) < 0.9 ? v.cross(n, [1, 0, 0]) : v.cross(n, [0, 1, 0]);
  }
  t = v.normalize(t);
  const w = Math.sign(v.dot(v.cross(n, t), Bsum)) || 1;
  return { N: n, T: t, B: v.scale(v.cross(n, t), w), w };
}

// Returns cornerFrames[faceIndex][cornerIndex] = { N, T, B, w } or null for
// faces whose UVs cannot define a tangent space.
export function computeTangentFrames(mesh, options = {}) {
  const uvEpsilon = options.uvEpsilon ?? 1e-12;
  const faceSpaces = mesh.faces.map((face) => faceTangentSpace(mesh, face, uvEpsilon));
  const buckets = new Map();

  mesh.faces.forEach((face, fi) => {
    const ts = faceSpaces[fi];
    if (!ts) return;
    for (const corner of face.corners) {
      const key = `${corner.p}|${corner.t}|${corner.n}|${ts.handedness}`;
      let bucket = buckets.get(key);
      if (!bucket) {
        bucket = { T: [0, 0, 0], B: [0, 0, 0] };
        buckets.set(key, bucket);
      }
      v.addInPlace(bucket.T, ts.T);
      v.addInPlace(bucket.B, ts.B);
    }
  });

  const cornerFrames = mesh.faces.map((face, fi) => {
    const ts = faceSpaces[fi];
    if (!ts) return null;
    return face.corners.map((corner) => {
      const key = `${corner.p}|${corner.t}|${corner.n}|${ts.handedness}`;
      const bucket = buckets.get(key);
      return orthonormalFrame(cornerNormal(mesh, face, corner), bucket.T, bucket.B);
    });
  });

  return { cornerFrames, faceSpaces };
}
