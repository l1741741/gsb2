// Resampling for line art.
//
// Two modes share the same exact-area footprint so their results are directly
// comparable pixel for pixel:
//
//   * `box`  – ordinary area-average downscale, the baseline an artist gets
//              from a normal image editor or atlas packer.
//   * `line` – same average, but each output pixel that overlaps a protected
//              line core is pulled toward the strongest source coverage in its
//              footprint. The blend weight comes from the feathered protection
//              map, so only line cores (and a narrow feathered band) change;
//              soft shadows, halos and empty space keep the ordinary result.
//
// Colour math is done in premultiplied space and written back as straight
// alpha. Pixels with alpha 0 are forced to RGB 0,0,0, so the output PNG can
// never carry invisible undercolour (requirement 1).

function clamp01(value) {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

function footprintRange(outputIndex, scale, sourceSize) {
  const start = outputIndex / scale;
  const end = (outputIndex + 1) / scale;
  const first = Math.max(0, Math.floor(start));
  const last = Math.min(sourceSize - 1, Math.ceil(end) - 1);
  return { start, end, first, last };
}

function bilinear(image, sx, sy) {
  const { width, height, data } = image;
  const x0 = Math.max(0, Math.min(width - 1, Math.floor(sx)));
  const y0 = Math.max(0, Math.min(height - 1, Math.floor(sy)));
  const x1 = Math.min(width - 1, x0 + 1);
  const y1 = Math.min(height - 1, y0 + 1);
  const tx = clamp01(sx - x0);
  const ty = clamp01(sy - y0);
  const sample = (x, y) => {
    const p = (y * width + x) * 4;
    const a = data[p + 3] / 255;
    return { r: (data[p] / 255) * a, g: (data[p + 1] / 255) * a, b: (data[p + 2] / 255) * a, a };
  };
  const p00 = sample(x0, y0);
  const p10 = sample(x1, y0);
  const p01 = sample(x0, y1);
  const p11 = sample(x1, y1);
  const w00 = (1 - tx) * (1 - ty);
  const w10 = tx * (1 - ty);
  const w01 = (1 - tx) * ty;
  const w11 = tx * ty;
  return {
    r: p00.r * w00 + p10.r * w10 + p01.r * w01 + p11.r * w11,
    g: p00.g * w00 + p10.g * w10 + p01.g * w01 + p11.g * w11,
    b: p00.b * w00 + p10.b * w10 + p01.b * w01 + p11.b * w11,
    a: p00.a * w00 + p10.a * w10 + p01.a * w01 + p11.a * w11,
  };
}

function writePixel(out, index, r, g, b, a) {
  const o = index * 4;
  // Quantise alpha first, then derive RGB from *that* value. A float alpha
  // such as 0.001 would otherwise round the alpha byte to 0 while leaving an
  // invisible RGB colour in the file.
  const alphaByte = Math.round(clamp01(a) * 255);
  if (a <= 0 || alphaByte === 0) {
    out[o] = 0;
    out[o + 1] = 0;
    out[o + 2] = 0;
    out[o + 3] = 0;
    return;
  }
  const inv = 1 / a;
  out[o] = Math.round(clamp01(r * inv) * 255);
  out[o + 1] = Math.round(clamp01(g * inv) * 255);
  out[o + 2] = Math.round(clamp01(b * inv) * 255);
  out[o + 3] = alphaByte;
}

/**
 * Area-average resample with optional thin-line reconstruction.
 *
 * @param {{width:number,height:number,data:Uint8Array}} image straight RGBA8
 * @param {number} outWidth
 * @param {number} outHeight
 * @param {object} [options]
 * @param {'box'|'line'} [options.mode]
 * @param {Float32Array|null} [options.weights] source-space protection weights 0..1
 * @param {number} [options.lineStrength] 0..1, how far toward the peak a protected pixel moves
 */
export function resample(image, outWidth, outHeight, options = {}) {
  const { width, height, data } = image;
  if (!Number.isInteger(outWidth) || !Number.isInteger(outHeight) || outWidth <= 0 || outHeight <= 0) {
    throw new RangeError('output width and height must be positive integers');
  }
  const mode = options.mode ?? 'box';
  if (mode !== 'box' && mode !== 'line') throw new Error(`unknown resample mode: ${mode}`);
  const scaleX = outWidth / width;
  const scaleY = outHeight / height;
  const out = new Uint8Array(outWidth * outHeight * 4);
  const weights = options.weights ?? null;
  if (mode === 'line' && (!weights || weights.length !== width * height)) {
    throw new Error('line mode requires a source-sized protection weight map');
  }
  const lineStrength = clamp01(options.lineStrength ?? 1);

  if (scaleX > 1 || scaleY > 1) {
    for (let oy = 0; oy < outHeight; oy += 1) {
      for (let ox = 0; ox < outWidth; ox += 1) {
        const sx = (ox + 0.5) / scaleX - 0.5;
        const sy = (oy + 0.5) / scaleY - 0.5;
        const sample = bilinear(image, sx, sy);
        writePixel(out, oy * outWidth + ox, sample.r, sample.g, sample.b, sample.a);
      }
    }
    return {
      width: outWidth,
      height: outHeight,
      data: out,
      stats: {
        mode,
        upscaled: true,
        scaleX,
        scaleY,
        meanAlpha: meanAlpha({ width: outWidth, height: outHeight, data: out }),
        protectedPixels: 0,
      },
    };
  }

  const areaX = 1 / scaleX;
  const areaY = 1 / scaleY;
  const footprintArea = areaX * areaY;
  let protectedPixels = 0;

  for (let oy = 0; oy < outHeight; oy += 1) {
    const ry = footprintRange(oy, scaleY, height);
    for (let ox = 0; ox < outWidth; ox += 1) {
      const rx = footprintRange(ox, scaleX, width);

      let accA = 0;
      let accR = 0;
      let accG = 0;
      let accB = 0;
      let weightAcc = 0;
      // The peak is chosen only among *protected* source pixels. A soft
      // shadow that happens to sit inside the same footprint as a line must
      // not be promoted to full opacity just because the line is there.
      let maxAlpha = 0;
      let maxR = 0;
      let maxG = 0;
      let maxB = 0;

      for (let sy = ry.first; sy <= ry.last; sy += 1) {
        const wy = Math.min(ry.end, sy + 1) - Math.max(ry.start, sy);
        if (wy <= 0) continue;
        for (let sx = rx.first; sx <= rx.last; sx += 1) {
          const wx = Math.min(rx.end, sx + 1) - Math.max(rx.start, sx);
          if (wx <= 0) continue;
          const w = wx * wy;
          const p = (sy * width + sx) * 4;
          const a = data[p + 3] / 255;
          const sourceWeight = weights ? weights[sy * width + sx] : 0;
          if (weights) weightAcc += sourceWeight * w;
          if (a <= 0) continue;
          const r = (data[p] / 255) * a;
          const g = (data[p + 1] / 255) * a;
          const b = (data[p + 2] / 255) * a;
          accA += a * w;
          accR += r * w;
          accG += g * w;
          accB += b * w;
          if (mode === 'line') {
            if (sourceWeight > 0.02 && a > maxAlpha) {
              maxAlpha = a;
              maxR = r;
              maxG = g;
              maxB = b;
            }
          }
        }
      }

      let alpha = accA / footprintArea;
      let premulR = accR / footprintArea;
      let premulG = accG / footprintArea;
      let premulB = accB / footprintArea;

      if (mode === 'line' && maxAlpha > alpha && weightAcc > 0) {
        const w = clamp01((weightAcc / footprintArea) * lineStrength);
        if (w > 0) {
          const boosted = alpha + (maxAlpha - alpha) * w;
          const mix = w;
          // Move the premultiplied colour toward the peak pixel's colour in
          // the same proportion as the alpha lift, so the stroke keeps its hue.
          premulR = premulR * (1 - mix) + maxR * mix;
          premulG = premulG * (1 - mix) + maxG * mix;
          premulB = premulB * (1 - mix) + maxB * mix;
          alpha = boosted;
          protectedPixels += 1;
        }
      }

      writePixel(out, oy * outWidth + ox, premulR, premulG, premulB, alpha);
    }
  }

  return {
    width: outWidth,
    height: outHeight,
    data: out,
    stats: {
      mode,
      upscaled: false,
      scaleX,
      scaleY,
      meanAlpha: meanAlpha({ width: outWidth, height: outHeight, data: out }),
      protectedPixels,
    },
  };
}

function meanAlpha(image) {
  let sum = 0;
  for (let i = 3; i < image.data.length; i += 4) sum += image.data[i] / 255;
  return sum / (image.width * image.height);
}

/**
 * Area-average resample of a scalar field (e.g. protection weights into output
 * space for diagnostics).
 */
export function resampleScalar(values, width, height, outWidth, outHeight) {
  const out = new Float32Array(outWidth * outHeight);
  const scaleX = outWidth / width;
  const scaleY = outHeight / height;
  const area = (1 / scaleX) * (1 / scaleY);
  for (let oy = 0; oy < outHeight; oy += 1) {
    const ry = footprintRange(oy, scaleY, height);
    for (let ox = 0; ox < outWidth; ox += 1) {
      const rx = footprintRange(ox, scaleX, width);
      let acc = 0;
      for (let sy = ry.first; sy <= ry.last; sy += 1) {
        const wy = Math.min(ry.end, sy + 1) - Math.max(ry.start, sy);
        if (wy <= 0) continue;
        for (let sx = rx.first; sx <= rx.last; sx += 1) {
          const wx = Math.min(rx.end, sx + 1) - Math.max(rx.start, sx);
          if (wx <= 0) continue;
          acc += values[sy * width + sx] * wx * wy;
        }
      }
      out[oy * outWidth + ox] = acc / area;
    }
  }
  return out;
}

/**
 * Amplified difference image between two same-sized RGBA images.
 *
 * Background is dark grey. Red means image B has more coverage than A
 * (the protected result strengthened a stroke). Cyan means B has less.
 * The green channel adds pure colour change at equal alpha.
 */
export function differenceImage(a, b, { gain = 4 } = {}) {
  if (a.width !== b.width || a.height !== b.height) {
    throw new Error('difference images must have the same dimensions');
  }
  const { width, height } = a;
  const out = new Uint8Array(width * height * 4);
  let sumAbs = 0;
  let changed = 0;
  const deltas = new Float64Array(width * height);

  for (let i = 0; i < width * height; i += 1) {
    const p = i * 4;
    const aa = a.data[p + 3] / 255;
    const ab = b.data[p + 3] / 255;
    const da = ab - aa;
    const abs = Math.abs(da);
    deltas[i] = abs;
    sumAbs += abs;
    const colourDelta = (
      Math.abs(a.data[p] - b.data[p]) +
      Math.abs(a.data[p + 1] - b.data[p + 1]) +
      Math.abs(a.data[p + 2] - b.data[p + 2])
    ) / (3 * 255);
    const o = i * 4;
    if (abs < 1e-4 && colourDelta < 1e-4) {
      out[o] = 20;
      out[o + 1] = 20;
      out[o + 2] = 20;
      out[o + 3] = 255;
      continue;
    }
    changed += 1;
    const strength = Math.min(1, abs * gain);
    const colour = Math.min(1, colourDelta * gain);
    if (da >= 0) {
      out[o] = Math.round(25 + strength * 230);
      out[o + 1] = Math.round(25 + colour * 190);
      out[o + 2] = Math.round(25 + colour * 60);
    } else {
      out[o] = Math.round(25 + colour * 40);
      out[o + 1] = Math.round(25 + strength * 200 + colour * 40);
      out[o + 2] = Math.round(25 + strength * 230);
    }
    out[o + 3] = 255;
  }

  const sorted = Array.from(deltas).sort((x, y) => x - y);
  const pick = (q) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] : 0);
  return {
    image: { width, height, data: out },
    stats: {
      meanAbsAlphaDelta: sumAbs / (width * height),
      p95AbsAlphaDelta: pick(0.95),
      p99AbsAlphaDelta: pick(0.99),
      maxAbsAlphaDelta: sorted.length ? sorted[sorted.length - 1] : 0,
      changedPixels: changed,
    },
  };
}
