// Ray / triangle mesh intersection used for picking. All meshes are opaque
// and single-sided in winding, but selection must work from any angle, so
// triangles are treated as double-sided for the hit test.

import { mat4Multiply, transformPoint } from './math.js';

// Möller–Trumbore. Returns the ray t parameter or Infinity when there is no hit.
export function rayTriangle(origin, direction, a, b, c) {
  const edge1x = b[0] - a[0];
  const edge1y = b[1] - a[1];
  const edge1z = b[2] - a[2];
  const edge2x = c[0] - a[0];
  const edge2y = c[1] - a[1];
  const edge2z = c[2] - a[2];

  const px = direction[1] * edge2z - direction[2] * edge2y;
  const py = direction[2] * edge2x - direction[0] * edge2z;
  const pz = direction[0] * edge2y - direction[1] * edge2x;

  const determinant = edge1x * px + edge1y * py + edge1z * pz;
  if (Math.abs(determinant) < 1e-10) return Infinity;

  const inverse = 1 / determinant;
  const tx = origin[0] - a[0];
  const ty = origin[1] - a[1];
  const tz = origin[2] - a[2];

  const u = (tx * px + ty * py + tz * pz) * inverse;
  if (u < 0 || u > 1) return Infinity;

  const qx = ty * edge1z - tz * edge1y;
  const qy = tz * edge1x - tx * edge1z;
  const qz = tx * edge1y - ty * edge1x;
  const v = (direction[0] * qx + direction[1] * qy + direction[2] * qz) * inverse;
  if (v < 0 || u + v > 1) return Infinity;

  const t = (edge2x * qx + edge2y * qy + edge2z * qz) * inverse;
  return t >= 0 ? t : Infinity;
}

// Hit test a part's whole mesh. The ray lives in world space, so each triangle
// is transformed by the part's model matrix once.
export function raycastPart(ray, part) {
  const { positions, indices } = part.mesh;
  let nearest = Infinity;
  for (let i = 0; i < indices.length; i += 3) {
    const a = modelPoint(part, positions, indices[i]);
    const b = modelPoint(part, positions, indices[i + 1]);
    const c = modelPoint(part, positions, indices[i + 2]);
    const t = rayTriangle(ray.origin, ray.direction, a, b, c);
    if (t < nearest) nearest = t;
  }
  return nearest;
}

function modelPoint(part, positions, index) {
  return transformPoint(part.model, [
    positions[index * 3],
    positions[index * 3 + 1],
    positions[index * 3 + 2],
  ]);
}

// Returns the nearest part id under a ray, or null when nothing is hit.
export function pickPart(ray, parts) {
  let best = null;
  let bestDistance = Infinity;
  for (const part of parts) {
    const distance = raycastPart(ray, parts[part.id]);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = part.id;
    }
  }
  return best;
}

export function composeViewProjection(view, projection) {
  return mat4Multiply(projection, view);
}
