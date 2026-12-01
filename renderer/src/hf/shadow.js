// Object-space cast-shadow computation for the height field.
//
// The shadow map is evaluated in plaque/world coordinates from the light
// direction alone. The camera never appears here, so rotating the view can
// move shadows on screen but can never rotate the shadow pattern itself.
//
// Method: for every valid sample, march a ray from the surface toward the
// light in physical millimetres. A sample whose terrain height rises above
// the ray is occluded. March spacing is half the smaller grid pitch so
// one-sample ridges are still crossed. Rays stop at the image rectangle
// boundary: terrain outside the input is unknown and is never invented.

import { isNoDataAt, zMm, gridPitchMm, sampleXY } from './field.js';

export function lightVector(params) {
  const az = (params.lightAzDeg * Math.PI) / 180;
  const el = (params.lightElDeg * Math.PI) / 180;
  const cosEl = Math.cos(el);
  return {
    az,
    el,
    Lx: cosEl * Math.cos(az),
    Ly: cosEl * Math.sin(az),
    Lz: Math.sin(el),
    // tan(elevation): vertical ray rise per horizontal millimetre toward light.
    slope: Math.tan(el),
  };
}

/**
 * @returns {{factor: Float32Array, blocked: Uint8Array, stats: object, light: object}}
 * factor[k] is 1 for fully shadowed samples, 0 otherwise (hard mask; screen
 * interpolation softens edges in the raster view).
 */
export function computeShadowMap(field, params) {
  const n = field.nx * field.ny;
  const factor = new Float32Array(n);
  const blocked = new Uint8Array(n);
  const { dx, dy } = gridPitchMm(field);
  const step = Math.min(dx, dy) * 0.5;
  const { Lx, Ly, Lz, slope } = lightVector(params);
  const W = field.physicalWidthMm;
  const H = field.physicalHeightMm;

  const stats = { cells: 0, valid: 0, shadowed: 0, maxSteps: 0, raysReachingEdge: 0 };

  // Nearly vertical light: no horizontal shadow projection.
  if (Lz > 0.9998) {
    stats.cells = n;
    return { factor, blocked, stats, light: { Lx, Ly, Lz, slope } };
  }

  const hl = Math.hypot(Lx, Ly);
  const hx = Lx / hl;
  const hy = Ly / hl;

  for (let j = 0; j < field.ny; j += 1) {
    for (let i = 0; i < field.nx; i += 1) {
      const k = j * field.nx + i;
      stats.cells += 1;
      if (isNoDataAt(field, k)) continue;
      stats.valid += 1;

      const { x, y } = sampleXY(field, i, j);
      const z0 = zMm(field, k, params);

      // Positive exit distance from the centered rectangle along h.
      let tExit = Infinity;
      if (Math.abs(hx) > 1e-9) {
        const bound = hx > 0 ? W / 2 : -W / 2;
        tExit = Math.min(tExit, (bound - x) / hx);
      }
      if (Math.abs(hy) > 1e-9) {
        const bound = hy > 0 ? H / 2 : -H / 2;
        tExit = Math.min(tExit, (bound - y) / hy);
      }
      if (!Number.isFinite(tExit) || tExit <= 0) tExit = Math.hypot(W, H);

      let hit = false;
      let steps = 0;
      for (let t = step; t <= tExit; t += step) {
        steps += 1;
        const qx = x + hx * t;
        const qy = y + hy * t;

        // Nearest sample lattice lookup (integer index = sample center).
        const gi = (qx + W / 2) / dx - 0.5;
        const gj = (H / 2 - qy) / dy - 0.5;
        const ii = Math.round(gi);
        const jj = Math.round(gj);
        if (ii < 0 || ii >= field.nx || jj < 0 || jj >= field.ny) break;
        const qk = jj * field.nx + ii;
        if (isNoDataAt(field, qk)) continue; // missing data never blocks
        const zTerrain = zMm(field, qk, params);
        const zRay = z0 + slope * t;
        if (zTerrain > zRay + 1e-6) {
          hit = true;
          break;
        }
      }
      if (steps > stats.maxSteps) stats.maxSteps = steps;
      if (hit) {
        blocked[k] = 1;
        factor[k] = 1;
        stats.shadowed += 1;
      } else {
        stats.raysReachingEdge += 1;
      }
    }
  }

  return { factor, blocked, stats, light: { Lx, Ly, Lz, slope } };
}

/**
 * Object-space shadow mask as an 8-bit grayscale Uint8Array at grid
 * resolution: shadowed sample -> 255 (mask convention), lit -> 0.
 * Used for the top-down export and diagnostic checks.
 */
export function shadowMaskGray8(shadow) {
  const out = new Uint8Array(shadow.factor.length);
  for (let k = 0; k < shadow.factor.length; k += 1) {
    out[k] = shadow.factor[k] >= 0.5 ? 255 : 0;
  }
  return out;
}
