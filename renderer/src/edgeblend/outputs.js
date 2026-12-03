// Projector output images and wall-space sampling.
//
// The wallpaper is anchored to the wall (artwork rectangle in mm), not to each
// projector's image. Each projector's output pixel samples the wallpaper at the
// wall point its own optics place there, so both machines show the same wall
// geometry. In the overlap each output is multiplied by its light share; their
// sum is the wall appearance.

import { createBlendField, createQuadTester } from './geometry.js';
import { createProjectorMapping, applyMatrix3 } from './projective.js';

function sampleSourceBilinear(source, u, v) {
  const { data, width, height } = source;
  const x = Math.min(1, Math.max(0, u)) * (width - 1);
  const y = Math.min(1, Math.max(0, v)) * (height - 1);
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const x1 = Math.min(x0 + 1, width - 1);
  const y1 = Math.min(y0 + 1, height - 1);
  const fx = x - x0;
  const fy = y - y0;
  const i00 = (y0 * width + x0) * 4;
  const i10 = (y0 * width + x1) * 4;
  const i01 = (y1 * width + x0) * 4;
  const i11 = (y1 * width + x1) * 4;
  const w00 = (1 - fx) * (1 - fy);
  const w10 = fx * (1 - fy);
  const w01 = (1 - fx) * fy;
  const w11 = fx * fy;
  return [
    data[i00] * w00 + data[i10] * w10 + data[i01] * w01 + data[i11] * w11,
    data[i00 + 1] * w00 + data[i10 + 1] * w10 + data[i01 + 1] * w01 + data[i11 + 1] * w11,
    data[i00 + 2] * w00 + data[i10 + 2] * w10 + data[i01 + 2] * w01 + data[i11 + 2] * w11,
    data[i00 + 3] * w00 + data[i10 + 3] * w10 + data[i01 + 3] * w01 + data[i11 + 3] * w11,
  ];
}

export function wallPointToSourceUv(artwork, point) {
  return {
    u: (point.x - artwork.x) / artwork.width,
    v: (point.y - artwork.y) / artwork.height,
  };
}

// Builds one projector's output image (source × light share) at the requested
// resolution. `otherQuad` enables the overlap fade; without it the output is a
// straight projection of the wallpaper.
export function buildProjectorOutput({ projector, otherQuad, artwork, source, width, height }) {
  const outWidth = width ?? projector.resolution.width;
  const outHeight = height ?? projector.resolution.height;
  const quad = projector.quad;
  const mapping = createProjectorMapping(quad);
  // The field is always built in (self, other) order, so gains[0] is self.
  const gainAt = otherQuad ? createGainSampler(projector, otherQuad) : null;
  const data = new Uint8ClampedArray(outWidth * outHeight * 4);

  for (let row = 0; row < outHeight; row += 1) {
    const v = (row + 0.5) / outHeight;
    for (let col = 0; col < outWidth; col += 1) {
      const u = (col + 0.5) / outWidth;
      let wall;
      try {
        wall = applyMatrix3(mapping.matrix, u, v);
      } catch {
        continue; // pixel behind the projective horizon: leave black
      }
      const gain = gainAt ? gainAt(u, v) : 1;
      const srcUv = wallPointToSourceUv(artwork, wall);
      const offset = (row * outWidth + col) * 4;
      data[offset + 3] = 255;
      if (srcUv.u < 0 || srcUv.u > 1 || srcUv.v < 0 || srcUv.v > 1 || gain <= 0) continue;
      const rgb = sampleSourceBilinear(source, srcUv.u, srcUv.v);
      const coverageAlpha = (rgb[3] / 255) * gain;
      data[offset] = rgb[0] * coverageAlpha;
      data[offset + 1] = rgb[1] * coverageAlpha;
      data[offset + 2] = rgb[2] * coverageAlpha;
    }
  }
  return { name: projector.name, width: outWidth, height: outHeight, data };
}

// Bilinear read of projector output image at normalised image coordinates.
export function sampleOutputAtUnit(output, u, v) {
  if (!output) return null;
  if (u < 0 || v < 0 || u > 1 || v > 1) return null;
  const { data, width, height } = output;
  const x = u * width - 0.5;
  const y = v * height - 0.5;
  const x0 = Math.min(width - 1, Math.max(0, Math.floor(x)));
  const y0 = Math.min(height - 1, Math.max(0, Math.floor(y)));
  const x1 = Math.min(width - 1, Math.max(0, x0 + 1));
  const y1 = Math.min(height - 1, Math.max(0, y0 + 1));
  const fx = Math.min(1, Math.max(0, x - x0));
  const fy = Math.min(1, Math.max(0, y - y0));
  const i00 = (y0 * width + x0) * 4;
  const i10 = (y0 * width + x1) * 4;
  const i01 = (y1 * width + x0) * 4;
  const i11 = (y1 * width + x1) * 4;
  const w00 = (1 - fx) * (1 - fy);
  const w10 = fx * (1 - fy);
  const w01 = (1 - fx) * fy;
  const w11 = fx * fy;
  return [
    (data[i00] * w00 + data[i10] * w10 + data[i01] * w01 + data[i11] * w11) / 255,
    (data[i00 + 1] * w00 + data[i10 + 1] * w10 + data[i01 + 1] * w01 + data[i11 + 1] * w11) / 255,
    (data[i00 + 2] * w00 + data[i10 + 2] * w10 + data[i01 + 2] * w01 + data[i11 + 2] * w11) / 255,
  ];
}

// Wall-appearance composition from both outputs, sum of light. Return null when
// neither projector covers the point.
export function composeWallPoint({ point, mappings, outputs }) {
  let hits = 0;
  let r = 0;
  let g = 0;
  let b = 0;
  for (const mapping of mappings) {
    const unit = mapping.wallToUnit(point);
    if (!unit) continue;
    if (unit.x < 0 || unit.y < 0 || unit.x > 1 || unit.y > 1) continue;
    const sample = sampleOutputAtUnit(outputs[mapping.name], unit.x, unit.y);
    if (!sample) continue;
    hits += 1;
    r += sample[0];
    g += sample[1];
    b += sample[2];
  }
  if (hits === 0) return null;
  return {
    hits,
    rgb: [
      Math.min(255, Math.round(r * 255)),
      Math.min(255, Math.round(g * 255)),
      Math.min(255, Math.round(b * 255)),
    ],
  };
}

export function buildOutputs({ rig, artwork, source, scale = 1 }) {
  const byName = new Map(rig.projectors.map((p) => [p.name, p]));
  const quadA = byName.get('A')?.quad ?? null;
  const quadB = byName.get('B')?.quad ?? null;
  const outputs = {};
  for (const projector of rig.projectors) {
    const other = projector.name === 'A' ? quadB : quadA;
    outputs[projector.name] = buildProjectorOutput({
      projector,
      otherQuad: other,
      artwork,
      source,
      width: Math.max(1, Math.round(projector.resolution.width * scale)),
      height: Math.max(1, Math.round(projector.resolution.height * scale)),
    });
  }
  return outputs;
}

// Light share for one projector at normalised output coordinates (u, v). Uses
// the field built as (self, other) so the returned share is this projector's.
export function projectorGainAtWallPoint(projector, otherQuad, u, v) {
  const mapping = createProjectorMapping(projector.quad);
  const wall = applyMatrix3(mapping.matrix, u, v);
  if (!otherQuad) return 1;
  if (!createQuadTester(otherQuad)(wall.x, wall.y)) return 1;
  const field = createBlendField(projector.quad, otherQuad);
  const gains = [0, 0];
  field.gains(wall.x, wall.y, gains);
  return gains[0];
}

export function createGainSampler(projector, otherQuad) {
  const mapping = createProjectorMapping(projector.quad);
  if (!otherQuad) return () => 1;
  const inOther = createQuadTester(otherQuad);
  const field = createBlendField(projector.quad, otherQuad);
  const gains = [0, 0];
  return function gainAtUnit(u, v) {
    const wall = applyMatrix3(mapping.matrix, u, v);
    if (!inOther(wall.x, wall.y)) return 1;
    field.gains(wall.x, wall.y, gains);
    return gains[0];
  };
}

export function mappingsFor(rig) {
  return rig.projectors.map((projector) => ({
    name: projector.name,
    quad: projector.quad,
    ...createProjectorMapping(projector.quad),
  }));
}
