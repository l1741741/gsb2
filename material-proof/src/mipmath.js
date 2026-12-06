// Core mip math for normal/roughness surfaces.
//
// All functions are pure and work on plain Float32Array data so the same code
// runs in Node tests and in the browser demo. A surface is:
//
//   { width, height, nx, ny, nz, roughness }
//
// with each Float32Array holding width*height components in row-major order.
// Normals are unit vectors in local (tangent) space; roughness is the
// roughness-parameter alpha (0..1) used by a GGX-style material.

export const ALGORITHM_VERSION = 'toksvig-slope-variance-v1';

// Dimension of one pyramid level. Level 0 is the original size; every further
// level halves (rounded up) until both axes reach 1, so odd and elongated
// inputs are supported and the last level is exactly 1x1.
export function levelDimensions(width, height, level) {
  let w = width;
  let h = height;
  for (let i = 0; i < level; i += 1) {
    w = Math.max(1, Math.ceil(w / 2));
    h = Math.max(1, Math.ceil(h / 2));
  }
  return { width: w, height: h };
}

export function levelCount(width, height) {
  let count = 1;
  let w = width;
  let h = height;
  while (w > 1 || h > 1) {
    w = Math.max(1, Math.ceil(w / 2));
    h = Math.max(1, Math.ceil(h / 2));
    count += 1;
  }
  return count;
}

// Enumerate the source texels of the finer level that fall into destination
// texel (dstX, dstY). Source blocks are half-open rectangles [x0,x1) x [y0,y1),
// partition the whole source image without gaps or overlap, and always include
// border texels: when the source dimension is odd its last row/column is shared
// between the last two blocks instead of being dropped.
export function sourceBlock(srcWidth, srcHeight, dstX, dstY) {
  const x0 = Math.floor((dstX * srcWidth * 2) / (srcWidth + (srcWidth % 2)));
  const x1 = Math.floor(((dstX + 1) * srcWidth * 2) / (srcWidth + (srcWidth % 2)));
  const y0 = Math.floor((dstY * srcHeight * 2) / (srcHeight + (srcHeight % 2)));
  const y1 = Math.floor(((dstY + 1) * srcHeight * 2) / (srcHeight + (srcHeight % 2)));
  return {
    x0: Math.min(x0, srcWidth - 1),
    x1: Math.min(Math.max(x1, x0 + 1), srcWidth),
    y0: Math.min(y0, srcHeight - 1),
    y1: Math.min(Math.max(y1, y0 + 1), srcHeight),
  };
}

// Average the normals of a source block. Returns the mean normal and q, the
// length of the (un-normalised) mean: q === 1 means every normal agreed,
// q -> 0 means opposing normals cancelled. If all normals degenerate to zero a
// flat (+z) normal is returned so every pyramid level still holds valid data.
export function averageNormals(surface, block) {
  let sx = 0;
  let sy = 0;
  let sz = 0;
  let weight = 0;
  for (let y = block.y0; y < block.y1; y += 1) {
    for (let x = block.x0; x < block.x1; x += 1) {
      const index = y * surface.width + x;
      sx += surface.nx[index];
      sy += surface.ny[index];
      sz += surface.nz[index];
      weight += 1;
    }
  }
  const inv = weight > 0 ? 1 / weight : 0;
  const mx = sx * inv;
  const my = sy * inv;
  const mz = sz * inv;
  const q = Math.hypot(mx, my, mz);
  if (q < 1e-8) {
    return { nx: 0, ny: 0, nz: 1, q: 0 };
  }
  return { nx: mx / q, ny: my / q, nz: mz / q, q };
}

// Toksvig-style roughness propagation using slope-variance additivity.
//
// A normal distribution of length q (mean normal length) corresponds to an
// equivalent tangent-space slope variance. Slope variances add with the
// roughness variance already baked into the source texels, so flat regions
// keep exactly their input roughness while opposing fine normals widen the
// highlight. Roughness stays inside [0,1] at every level.
export function combineRoughness(meanRoughness, q) {
  const clampedQ = Math.min(1, Math.max(0, q));
  if (clampedQ >= 1 - 1e-7) return Math.min(1, Math.max(0, meanRoughness));
  // Toksvig 2004: equivalent variance of the normal distribution.
  const variance = (1 - clampedQ * clampedQ) / (clampedQ * clampedQ);
  const base = meanRoughness * meanRoughness;
  return Math.min(1, Math.sqrt(base + variance));
}

// Average roughness of a source block (area-weighted, uniform weights here).
export function averageRoughness(surface, block) {
  let sum = 0;
  let weight = 0;
  for (let y = block.y0; y < block.y1; y += 1) {
    for (let x = block.x0; x < block.x1; x += 1) {
      sum += surface.roughness[y * surface.width + x];
      weight += 1;
    }
  }
  return weight > 0 ? sum / weight : 0;
}

// Fraction of the *finer* level covered by a block relative to a full 2x2
// block. Interior blocks cover 4 source texels (1.0); blocks on the border of
// an odd-sized level cover fewer because the dimension rounded up. Recording
// this proves border texels still participate instead of being padded away.
export function blockCoverage(block) {
  return ((block.x1 - block.x0) * (block.y1 - block.y0)) / 4;
}
