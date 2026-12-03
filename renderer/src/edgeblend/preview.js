// Wall preview raster. Each wall pixel asks: which projectors cover it, and
// (in the overlap) what fraction of the light belongs to each. The wallpaper is
// read at the wall point, and the light shares come from the same blend field
// the exported pair uses, so the preview and the exports share one contract.

import { createBlendField, createQuadTester } from './geometry.js';

export const VIEW_MODES = Object.freeze(['composite', 'a-only', 'b-only']);

export function viewModeLabel(mode) {
  return { composite: '双机合成', 'a-only': '仅投影机 A', 'b-only': '仅投影机 B' }[mode] ?? mode;
}

// Precomputes per-projector sampling state for repeated previews at a fixed
// resolution, which is what the UI does on every drag frame.
export function createPreviewEngine({ rig, artwork, source, bounds, mode = 'composite' }) {
  const byName = new Map(rig.projectors.map((p) => [p.name, p]));
  const a = byName.get('A');
  const b = byName.get('B');
  if (!a || !b) throw new TypeError('both projectors are required');
  const quadA = a.quad;
  const quadB = b.quad;
  const inA = createQuadTester(quadA);
  const inB = createQuadTester(quadB);
  const field = createBlendField(quadA, quadB);
  const gains = [0, 0];

  function wallpaperUv(x, y) {
    return { u: (x - artwork.x) / artwork.width, v: (y - artwork.y) / artwork.height };
  }

  // Reads the wallpaper directly from the source image. The preview shows the
  // wall as it will look, independent of the resolution of the exported pair.
  function sourceSample(x, y, out) {
    const { u, v } = wallpaperUv(x, y);
    if (u < 0 || v < 0 || u > 1 || v > 1) return null;
    const { data, width, height } = source;
    const px = Math.min(width - 1, Math.max(0, u * (width - 1)));
    const py = Math.min(height - 1, Math.max(0, v * (height - 1)));
    const x0 = Math.floor(px);
    const y0 = Math.floor(py);
    const x1 = Math.min(x0 + 1, width - 1);
    const y1 = Math.min(y0 + 1, height - 1);
    const fx = px - x0;
    const fy = py - y0;
    const i00 = (y0 * width + x0) * 4;
    const i10 = (y0 * width + x1) * 4;
    const i01 = (y1 * width + x0) * 4;
    const i11 = (y1 * width + x1) * 4;
    out[0] = data[i00] * (1 - fx) * (1 - fy) + data[i10] * fx * (1 - fy)
      + data[i01] * (1 - fx) * fy + data[i11] * fx * fy;
    out[1] = data[i00 + 1] * (1 - fx) * (1 - fy) + data[i10 + 1] * fx * (1 - fy)
      + data[i01 + 1] * (1 - fx) * fy + data[i11 + 1] * fx * fy;
    out[2] = data[i00 + 2] * (1 - fx) * (1 - fy) + data[i10 + 2] * fx * (1 - fy)
      + data[i01 + 2] * (1 - fx) * fy + data[i11 + 2] * fx * fy;
    return out;
  }

  function render(width, height, renderMode = mode) {
    const outWidth = Math.max(1, Math.round(width));
    const outHeight = Math.max(1, Math.round(height));
    const scaleX = outWidth / bounds.width;
    const scaleY = outHeight / bounds.height;
    const pixels = new Uint8ClampedArray(outWidth * outHeight * 4);
    const coverage = new Uint8Array(outWidth * outHeight);
    const rgb = [0, 0, 0];

    for (let row = 0; row < outHeight; row += 1) {
      const wallY = bounds.y + (row + 0.5) / scaleY;
      for (let col = 0; col < outWidth; col += 1) {
        const wallX = bounds.x + (col + 0.5) / scaleX;
        const coveredByA = inA(wallX, wallY);
        const coveredByB = inB(wallX, wallY);
        const index = row * outWidth + col;
        coverage[index] = (coveredByA ? 1 : 0) | (coveredByB ? 2 : 0);
        let r = 8;
        let g = 12;
        let b = 16;
        const useA = renderMode === 'composite' ? coveredByA : renderMode === 'a-only' && coveredByA;
        const useB = renderMode === 'composite' ? coveredByB : renderMode === 'b-only' && coveredByB;
        if (useA || useB) {
          const wallSample = sourceSample(wallX, wallY, rgb);
          if (wallSample) {
            let gainA = 1;
            let gainB = 1;
            if (useA && useB) {
              field.gains(wallX, wallY, gains);
              gainA = gains[0];
              gainB = gains[1];
            }
            // Each projector paints its own share of the source brightness.
            r = wallSample[0] * (useA ? gainA : 0) + wallSample[0] * (useB ? gainB : 0);
            g = wallSample[1] * (useA ? gainA : 0) + wallSample[1] * (useB ? gainB : 0);
            b = wallSample[2] * (useA ? gainA : 0) + wallSample[2] * (useB ? gainB : 0);
          }
        }
        const offset = index * 4;
        pixels[offset] = r;
        pixels[offset + 1] = g;
        pixels[offset + 2] = b;
        pixels[offset + 3] = 255;
      }
    }

    return {
      width: outWidth,
      height: outHeight,
      pixels,
      coverage,
      bounds: { ...bounds },
      scaleX,
      scaleY,
      wallToPixel(wx, wy) {
        return { x: (wx - bounds.x) * scaleX, y: (wy - bounds.y) * scaleY };
      },
      pixelToWall(px, py) {
        return { x: bounds.x + px / scaleX, y: bounds.y + py / scaleY };
      },
    };
  }

  return { render, projectors: [a, b], artwork, source };
}

export function renderWallPreview(options) {
  const engine = createPreviewEngine(options);
  return engine.render(options.width, options.height, options.mode);
}
