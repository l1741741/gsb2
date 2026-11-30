// Orthographic camera. The view direction is given as spherical angles:
// azimuth rotates around the world z axis, elevation lifts the camera.
// All projection math is linear, so a degenerate (edge-on) view simply yields
// zero-length 2D segments that the visibility pass drops — no NaN coordinates.

import { allFinite, cross, normalize, sub } from './geom.js';

export function makeViewBasis(azimuth, elevation) {
  if (![azimuth, elevation].every(Number.isFinite)) {
    throw new TypeError('camera angles must be finite numbers');
  }
  const ce = Math.cos(elevation);
  const forward = normalize([
    ce * Math.cos(azimuth),
    ce * Math.sin(azimuth),
    Math.sin(elevation),
  ]);

  // World up is +z. Near the pole, switch the reference so the cross product
  // never degenerates into a zero vector.
  const upRef = Math.abs(forward[2]) > 1 - 1e-9 ? [0, 1, 0] : [0, 0, 1];
  const right = normalize(cross(forward, upRef));
  const up = normalize(cross(right, forward));
  return { forward, right, up };
}

// Project one world point into screen space (unit scale, centered at origin).
export function projectPoint(point, basis) {
  const d = sub(point, [0, 0, 0]);
  const x = d[0] * basis.right[0] + d[1] * basis.right[1] + d[2] * basis.right[2];
  const y = d[0] * basis.up[0] + d[1] * basis.up[1] + d[2] * basis.up[2];
  const depth = d[0] * basis.forward[0] + d[1] * basis.forward[1] + d[2] * basis.forward[2];
  return { x, y, depth };
}

export class OrthoCamera {
  constructor(azimuth = -Math.PI / 4, elevation = Math.PI / 6) {
    this.azimuth = azimuth;
    this.elevation = elevation;
    this.center = [0, 0, 0];
    this.scale = 1; // world units per pixel is 1/scale; scale is pixels per unit
    this.updateBasis();
  }

  updateBasis() {
    this.basis = makeViewBasis(this.azimuth, this.elevation);
  }

  setAngles(azimuth, elevation) {
    this.azimuth = azimuth;
    // Clamp just short of the pole to keep the view stable.
    this.elevation = Math.max(-Math.PI / 2 + 1e-6, Math.min(Math.PI / 2 - 1e-6, elevation));
    this.updateBasis();
  }

  // Choose scale/center so the mesh fits a viewport with the given padding.
  fit(mesh, viewportWidth, viewportHeight, padding = 40) {
    const { min, max } = mesh.bounds;
    this.center = [
      (min[0] + max[0]) / 2,
      (min[1] + max[1]) / 2,
      (min[2] + max[2]) / 2,
    ];
    let sxMin = Infinity;
    let sxMax = -Infinity;
    let syMin = Infinity;
    let syMax = -Infinity;
    for (const corner of [min, max]) {
      for (const dz of [0, 1]) {
        for (const dy of [0, 1]) {
          for (const dx of [0, 1]) {
            const p = [
              dx ? max[0] : min[0],
              dy ? max[1] : min[1],
              dz ? max[2] : min[2],
            ];
            const q = this.project(p);
            sxMin = Math.min(sxMin, q.x);
            sxMax = Math.max(sxMax, q.x);
            syMin = Math.min(syMin, q.y);
            syMax = Math.max(syMax, q.y);
          }
        }
      }
    }
    const spanX = Math.max(sxMax - sxMin, 1e-9);
    const spanY = Math.max(syMax - syMin, 1e-9);
    this.scale = Math.min(
      (viewportWidth - padding * 2) / spanX,
      (viewportHeight - padding * 2) / spanY,
    );
    if (!Number.isFinite(this.scale) || this.scale <= 0) this.scale = 1;
    return this;
  }

  project(point) {
    const shifted = sub(point, this.center);
    const local = projectPoint(shifted, this.basis);
    return {
      x: local.x * this.scale,
      y: local.y * this.scale,
      depth: local.depth,
    };
  }

  // Full transform into pixel coordinates for a given viewport.
  projectToViewport(point, viewportWidth, viewportHeight) {
    const p = this.project(point);
    const x = p.x + viewportWidth / 2;
    const y = viewportHeight / 2 - p.y;
    const result = { x, y, depth: p.depth };
    if (!allFinite([x, y, p.depth])) {
      throw new Error('projection produced a non-finite coordinate');
    }
    return result;
  }
}
