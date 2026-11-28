import { createRaster } from './raster.js';

export function checkerboard(width, height, cell = 8, light = 235, dark = 200) {
  const raster = createRaster(width, height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const v = ((x / cell | 0) + (y / cell | 0)) % 2 === 0 ? light : dark;
      const i = (y * width + x) * 4;
      raster.data[i] = v;
      raster.data[i + 1] = v;
      raster.data[i + 2] = v;
      raster.data[i + 3] = 255;
    }
  }
  return raster;
}

/** Alpha-blends src over dst at offset (ox, oy). Both are RGBA rasters. */
export function blendOver(dst, src, ox, oy) {
  for (let y = 0; y < src.height; y += 1) {
    const dy = y + oy;
    if (dy < 0 || dy >= dst.height) continue;
    for (let x = 0; x < src.width; x += 1) {
      const dx = x + ox;
      if (dx < 0 || dx >= dst.width) continue;
      const s = (y * src.width + x) * 4;
      const a = src.data[s + 3];
      if (a === 0) continue;
      const d = (dy * dst.width + dx) * 4;
      if (a === 255) {
        dst.data[d] = src.data[s];
        dst.data[d + 1] = src.data[s + 1];
        dst.data[d + 2] = src.data[s + 2];
        dst.data[d + 3] = 255;
      } else {
        const inv = 255 - a;
        dst.data[d] = (src.data[s] * a + dst.data[d] * inv) / 255;
        dst.data[d + 1] = (src.data[s + 1] * a + dst.data[d + 1] * inv) / 255;
        dst.data[d + 2] = (src.data[s + 2] * a + dst.data[d + 2] * inv) / 255;
        dst.data[d + 3] = a + (dst.data[d + 3] * inv) / 255;
      }
    }
  }
  return dst;
}

export function magnifyNearest(raster, zoom) {
  if (!Number.isInteger(zoom) || zoom < 1) throw new Error(`zoom must be a positive integer, got ${zoom}`);
  const out = createRaster(raster.width * zoom, raster.height * zoom);
  for (let y = 0; y < out.height; y += 1) {
    const sy = (y / zoom) | 0;
    for (let x = 0; x < out.width; x += 1) {
      const sx = (x / zoom) | 0;
      const s = (sy * raster.width + sx) * 4;
      const d = (y * out.width + x) * 4;
      out.data[d] = raster.data[s];
      out.data[d + 1] = raster.data[s + 1];
      out.data[d + 2] = raster.data[s + 2];
      out.data[d + 3] = raster.data[s + 3];
    }
  }
  return out;
}

/**
 * Side-by-side preview on a checkerboard: left panel is the plain downscale,
 * right panel is the line-preserving result, both magnified with nearest
 * neighbor so individual output pixels stay visible.
 */
export function composePreview(plain, preserved, { zoom, gap = 8, margin = 8 } = {}) {
  if (plain.width !== preserved.width || plain.height !== preserved.height) {
    throw new Error('preview inputs must have the same dimensions');
  }
  const z = zoom ?? Math.max(1, Math.min(32, Math.ceil(160 / Math.max(plain.width, plain.height))));
  const panelW = plain.width * z;
  const panelH = plain.height * z;
  const out = checkerboard(margin * 2 + panelW * 2 + gap, margin * 2 + panelH, Math.max(4, z >> 1));
  blendOver(out, magnifyNearest(plain, z), margin, margin);
  blendOver(out, magnifyNearest(preserved, z), margin + panelW + gap, margin);
  return out;
}

/**
 * Difference image between plain and preserved output: brightness encodes
 * the amplified absolute alpha difference (gain 4), and QC break markers
 * (target-space pixels) are painted red on top.
 */
export function composeDiff(plain, preserved, markerPixels = [], { gain = 4 } = {}) {
  if (plain.width !== preserved.width || plain.height !== preserved.height) {
    throw new Error('diff inputs must have the same dimensions');
  }
  const { width, height } = plain;
  const out = createRaster(width, height);
  for (let i = 0; i < width * height; i += 1) {
    const d = i * 4;
    const v = Math.min(255, Math.abs(plain.data[i * 4 + 3] - preserved.data[i * 4 + 3]) * gain);
    out.data[d] = v;
    out.data[d + 1] = v;
    out.data[d + 2] = 0;
    out.data[d + 3] = 255;
  }
  for (const { x, y } of markerPixels) {
    if (x < 0 || y < 0 || x >= width || y >= height) continue;
    const d = (y * width + x) * 4;
    out.data[d] = 255;
    out.data[d + 1] = 32;
    out.data[d + 2] = 32;
    out.data[d + 3] = 255;
  }
  return out;
}
