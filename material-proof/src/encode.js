// Surface <-> PNG conversions, level export/import and proof manifests.
//
// Normals are stored as RGB with the common mapping byte = 0.5 + 0.5*n, so a
// flat +z normal becomes (128,128,255). Roughness is stored as grayscale using
// byte = round(255*r). Both mappings are invertible up to 8-bit quantization,
// which lets an exported level be re-imported and reproduce the same proof
// within a documented tolerance.

import { ALGORITHM_VERSION, levelDimensions } from './mipmath.js';
import { buildAwarePyramid } from './pyramid.js';
import { decodePng, encodePng } from './png.js';

export const QUANT_TOLERANCE_NORMAL = 1 / 127; // half a normal-map texel
export const QUANT_TOLERANCE_ROUGHNESS = 0.5 / 255;

function clamp01(value) {
  return Math.min(1, Math.max(0, value));
}

// Straight byte mapping byte = round(255 * (0.5 + 0.5*n)), shared by the
// Node encoder and the browser export path.
export function encodeNormalComponent(value) {
  return Math.round(clamp01(value * 0.5 + 0.5) * 255);
}

export function encodeNormalBytes(level) {
  const bytes = new Uint8ClampedArray(level.width * level.height * 3);
  for (let i = 0; i < level.width * level.height; i += 1) {
    bytes[i * 3] = encodeNormalComponent(level.nx[i]);
    bytes[i * 3 + 1] = encodeNormalComponent(level.ny[i]);
    bytes[i * 3 + 2] = encodeNormalComponent(level.nz[i]);
  }
  return bytes;
}

export function encodeRoughnessBytes(level) {
  const bytes = new Uint8ClampedArray(level.width * level.height);
  for (let i = 0; i < level.width * level.height; i += 1) {
    bytes[i] = Math.round(clamp01(level.roughness[i]) * 255);
  }
  return bytes;
}

// Decode normal RGB bytes. Naive pyramid levels store sub-unit vectors; those
// are decoded as-is (no forced renormalisation) so the sparkle reproduces.
export function decodeNormalBytes(width, height, data) {
  const count = width * height;
  const nx = new Float32Array(count);
  const ny = new Float32Array(count);
  const nz = new Float32Array(count);
  for (let i = 0; i < count; i += 1) {
    nx[i] = (data[i * 3] / 255) * 2 - 1;
    ny[i] = (data[i * 3 + 1] / 255) * 2 - 1;
    nz[i] = (data[i * 3 + 2] / 255) * 2 - 1;
  }
  return { nx, ny, nz };
}

export function decodeRoughnessBytes(width, height, data) {
  const roughness = new Float32Array(width * height);
  for (let i = 0; i < width * height; i += 1) {
    roughness[i] = data[i] / 255;
  }
  return roughness;
}

export function encodeNormalPng(level) {
  return encodePng(level.width, level.height, 3, encodeNormalBytes(level));
}

export function encodeRoughnessPng(level) {
  return encodePng(level.width, level.height, 1, encodeRoughnessBytes(level));
}

// Parse a normal RGB PNG into a surface-ready normal triple.
export function parseNormalPng(png) {
  if (png.channels !== 3) throw new Error('normal PNG must be RGB (colour type 2)');
  return { width: png.width, height: png.height, ...decodeNormalBytes(png.width, png.height, png.data) };
}

export function parseRoughnessPng(png) {
  if (png.channels !== 1) throw new Error('roughness PNG must be grayscale (colour type 0)');
  return {
    width: png.width,
    height: png.height,
    roughness: decodeRoughnessBytes(png.width, png.height, png.data),
  };
}

// Combine independently loaded normal and roughness PNGs into one surface.
export function surfaceFromPngs(normalPng, roughnessPng) {
  const normal = parseNormalPng(normalPng);
  const roughness = parseRoughnessPng(roughnessPng);
  if (normal.width !== roughness.width || normal.height !== roughness.height) {
    throw new Error(
      `normal ${normal.width}x${normal.height} and roughness ` +
      `${roughness.width}x${roughness.height} PNGs must be the same size`,
    );
  }
  return {
    width: normal.width,
    height: normal.height,
    nx: normal.nx,
    ny: normal.ny,
    nz: normal.nz,
    roughness: roughness.roughness,
  };
}

// Full export bundle for one pyramid level plus the metadata needed to rebuild
// the proof from the two PNGs alone.
export function exportLevel(pyramid, level, meta = {}) {
  if (level < 0 || level >= pyramid.levels.length) {
    throw new RangeError(`level ${level} does not exist`);
  }
  const current = pyramid.levels[level];
  const manifest = {
    format: 'material-proof-level-v1',
    algorithm: pyramid.algorithm,
    exportedLevel: level,
    totalLevels: pyramid.levels.length,
    width: current.width,
    height: current.height,
    source: meta.source ?? {
      normalPng: null,
      roughnessPng: null,
      width: pyramid.width,
      height: pyramid.height,
    },
    exportedAt: meta.exportedAt ?? null,
    levelSizes: pyramid.levels.map((entry) => ({
      level: entry.level,
      width: entry.width,
      height: entry.height,
    })),
    encoding: {
      normal: 'rgb bytes = round(255 * (n*0.5 + 0.5))',
      roughness: 'gray bytes = round(255 * r)',
    },
  };
  return {
    manifest,
    normalPng: encodeNormalPng(current),
    roughnessPng: encodeRoughnessPng(current),
  };
}

// Re-import an exported level and rebuild the pyramid that starts there. The
// rebuilt level 0 must match the exported texels within 8-bit quantization.
export function reimportLevel(normalPngBytes, roughnessPngBytes, manifest) {
  const normalPng = decodePng(normalPngBytes);
  const roughnessPng = decodePng(roughnessPngBytes);
  const surface = surfaceFromPngs(normalPng, roughnessPng);
  if (manifest && (surface.width !== manifest.width || surface.height !== manifest.height)) {
    throw new Error('manifest dimensions do not match the imported PNGs');
  }
  const pyramid = buildAwarePyramid(surface);
  return { surface, pyramid };
}

export { ALGORITHM_VERSION, levelDimensions };
