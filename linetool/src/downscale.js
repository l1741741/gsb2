import { clampRectToRaster, createRaster } from './raster.js';

/**
 * Explicit alignment convention shared by every step of the tool:
 *
 * - The source image occupies the continuous rectangle [0, sw] x [0, sh].
 * - Target pixel (tx, ty) covers the source rect
 *   [tx*sw/tw, (tx+1)*sw/tw) x [ty*sh/th, (ty+1)*sh/th).
 * - Source pixel (sx, sy) center sits at (sx+0.5, sy+0.5) and maps to target
 *   pixel (floor((sx+0.5)*tw/sw), floor((sy+0.5)*th/sh)).
 * - Corners align: source corner (0,0) is target corner (0,0).
 */
export function createAlignment(sourceWidth, sourceHeight, targetWidth, targetHeight) {
  for (const [name, value] of Object.entries({ sourceWidth, sourceHeight, targetWidth, targetHeight })) {
    if (!Number.isInteger(value) || value < 1) throw new Error(`${name} must be a positive integer, got ${value}`);
  }
  const sw = sourceWidth;
  const sh = sourceHeight;
  const tw = targetWidth;
  const th = targetHeight;
  return {
    sourceWidth: sw,
    sourceHeight: sh,
    targetWidth: tw,
    targetHeight: th,
    scaleX: sw / tw,
    scaleY: sh / th,
    targetPixelSourceRect(tx, ty) {
      return {
        x0: (tx * sw) / tw,
        y0: (ty * sh) / th,
        x1: ((tx + 1) * sw) / tw,
        y1: ((ty + 1) * sh) / th,
      };
    },
    targetPixelAt(x, y) {
      return {
        tx: Math.min(tw - 1, Math.max(0, Math.floor((x * tw) / sw))),
        ty: Math.min(th - 1, Math.max(0, Math.floor((y * th) / sh))),
      };
    },
    targetPixelForSourcePixel(sx, sy) {
      return this.targetPixelAt(sx + 0.5, sy + 0.5);
    },
  };
}

/** Per-target-index lists of overlapping source indices with coverage weights. */
function axisWeights(sourceSize, targetSize) {
  const result = [];
  for (let t = 0; t < targetSize; t += 1) {
    const f0 = (t * sourceSize) / targetSize;
    const f1 = ((t + 1) * sourceSize) / targetSize;
    const entries = [];
    for (let s = Math.floor(f0); s <= Math.ceil(f1) - 1; s += 1) {
      const weight = Math.min(f1, s + 1) - Math.max(f0, s);
      if (weight > 0) entries.push({ index: s, weight });
    }
    result.push(entries);
  }
  return result;
}

/**
 * Exact area (box) sampling of the source into the target grid, in
 * premultiplied-alpha space so that RGB junk hidden under alpha 0 cannot
 * bleed into visible pixels. Also collects per-target-pixel maxima used by
 * the line-preserving path.
 */
function boxSample(source, targetWidth, targetHeight, likelihood) {
  const { width: sw, height: sh, data } = source;
  const cols = axisWeights(sw, targetWidth);
  const rows = axisWeights(sh, targetHeight);
  const n = targetWidth * targetHeight;
  const weight = new Float64Array(n);
  const alphaSum = new Float64Array(n);
  const rSum = new Float64Array(n);
  const gSum = new Float64Array(n);
  const bSum = new Float64Array(n);
  const alphaMax = new Float64Array(n);
  const likeMax = new Float64Array(n);
  for (let ty = 0; ty < targetHeight; ty += 1) {
    for (let tx = 0; tx < targetWidth; tx += 1) {
      const t = ty * targetWidth + tx;
      for (const ry of rows[ty]) {
        const rowBase = ry.index * sw;
        for (const cx of cols[tx]) {
          const w = ry.weight * cx.weight;
          const s = (rowBase + cx.index) * 4;
          const a = data[s + 3];
          weight[t] += w;
          alphaSum[t] += w * a;
          rSum[t] += w * a * data[s];
          gSum[t] += w * a * data[s + 1];
          bSum[t] += w * a * data[s + 2];
          if (a > alphaMax[t]) alphaMax[t] = a;
          if (likelihood !== null) {
            const l = likelihood[rowBase + cx.index];
            if (l > likeMax[t]) likeMax[t] = l;
          }
        }
      }
    }
  }
  return { targetWidth, targetHeight, weight, alphaSum, rSum, gSum, bSum, alphaMax, likeMax };
}

function clampByte(value) {
  return value < 0 ? 0 : value > 255 ? 255 : Math.round(value);
}

function finishRaster(samples, boostToMax) {
  const { targetWidth, targetHeight, weight, alphaSum, rSum, gSum, bSum, alphaMax, likeMax } = samples;
  const out = createRaster(targetWidth, targetHeight);
  for (let i = 0; i < targetWidth * targetHeight; i += 1) {
    const d = i * 4;
    if (weight[i] <= 0) continue; // stays transparent black
    let alpha = alphaSum[i] / weight[i];
    if (boostToMax) alpha += (alphaMax[i] - alpha) * likeMax[i];
    const a = clampByte(alpha);
    if (a === 0 || alphaSum[i] <= 0) continue; // fully transparent: RGB stays 0 (no invisible base color)
    out.data[d] = clampByte(rSum[i] / alphaSum[i]);
    out.data[d + 1] = clampByte(gSum[i] / alphaSum[i]);
    out.data[d + 2] = clampByte(bSum[i] / alphaSum[i]);
    out.data[d + 3] = a;
  }
  return out;
}

/** Plain area-average downscale. Fully transparent output pixels get RGB 0. */
export function downscalePlain(source, targetWidth, targetHeight) {
  return finishRaster(boxSample(source, targetWidth, targetHeight, null), false);
}

/**
 * Per-source-pixel "thin line" likelihood in [0, 1]: the local contrast of
 * alpha against a blurred copy of itself. Thin strokes score high because
 * their alpha far exceeds their neighborhood average; soft shadows and
 * gradients score near zero because their alpha varies slowly. Pixels inside
 * protect regions are forced to 1.
 */
export function computeLineLikelihood(source, { contrast = 48, radius = 2, protect = [] } = {}) {
  const { width: w, height: h, data } = source;
  const stride = w + 1;
  const integral = new Float64Array((w + 1) * (h + 1));
  for (let y = 0; y < h; y += 1) {
    let rowSum = 0;
    for (let x = 0; x < w; x += 1) {
      rowSum += data[(y * w + x) * 4 + 3];
      integral[(y + 1) * stride + x + 1] = integral[y * stride + x + 1] + rowSum;
    }
  }
  const likelihood = new Float32Array(w * h);
  for (let y = 0; y < h; y += 1) {
    const y0 = Math.max(0, y - radius);
    const y1 = Math.min(h - 1, y + radius);
    for (let x = 0; x < w; x += 1) {
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(w - 1, x + radius);
      const area = (x1 - x0 + 1) * (y1 - y0 + 1);
      const sum = integral[(y1 + 1) * stride + x1 + 1]
        - integral[y0 * stride + x1 + 1]
        - integral[(y1 + 1) * stride + x0]
        + integral[y0 * stride + x0];
      const localContrast = data[(y * w + x) * 4 + 3] - sum / area;
      likelihood[y * w + x] = localContrast <= 0 ? 0 : Math.min(1, localContrast / contrast);
    }
  }
  for (const rect of protect) {
    const clamped = clampRectToRaster(rect, w, h);
    if (!clamped) continue;
    for (let y = clamped.y0; y < clamped.y1; y += 1) {
      for (let x = clamped.x0; x < clamped.x1; x += 1) likelihood[y * w + x] = 1;
    }
  }
  return likelihood;
}

/**
 * Line-preserving downscale. Target alpha is blended between the area
 * average and the footprint maximum by the (max-pooled) line likelihood, so
 * the effect is confined to pixels near thin strokes; soft regions keep the
 * plain averaged result. RGB always comes from the premultiplied average,
 * and fully transparent pixels keep RGB 0.
 */
export function downscalePreserveLines(source, targetWidth, targetHeight, options = {}) {
  const { contrast = 48, protect = [] } = options;
  const radius = options.radius ?? Math.max(
    1,
    Math.round(Math.max(source.width / targetWidth, source.height / targetHeight) / 2),
  );
  const likelihood = computeLineLikelihood(source, { contrast, radius, protect });
  return finishRaster(boxSample(source, targetWidth, targetHeight, likelihood), true);
}
