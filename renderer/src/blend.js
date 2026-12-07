/**
 * Alpha-aware helpers used by the remote-imposter compositor.
 *
 * The important rule: blend colours in premultiplied space. A straight-alpha
 * average of two RGBA photographs darkens every pixel where one photograph is
 * transparent and therefore stores black (or near-black) RGB. Premultiplying
 * first makes those pixels contribute exactly nothing, so transparent padding
 * never turns into an outline.
 */

function assertImageData(imageData, label) {
  if (!imageData || !imageData.data || !imageData.width || !imageData.height) {
    throw new TypeError(`${label} must be an ImageData-like object`);
  }
  const { width, height, data } = imageData;
  if (data.length !== width * height * 4) {
    throw new RangeError(`${label} data length does not match its dimensions`);
  }
}

/**
 * Linearly blend RGBA frames. Weights must sum to 1. The result is straight
 * alpha (the same layout ImageData uses), but colour is accumulated as
 * `colour * alpha * weight`, then divided by the resulting alpha.
 *
 * @param {Array<{data:Uint8ClampedArray,width:number,height:number,weight:number}>} frames
 */
export function blendPremultiplied(frames) {
  if (!Array.isArray(frames) || frames.length === 0) {
    throw new TypeError('blendPremultiplied requires at least one frame');
  }
  const first = frames[0];
  assertImageData(first, 'frame[0]');
  const width = first.width;
  const height = first.height;
  const pixelCount = width * height;
  let weightSum = 0;

  for (let index = 0; index < frames.length; index += 1) {
    const frame = frames[index];
    assertImageData(frame, `frame[${index}]`);
    if (frame.width !== width || frame.height !== height) {
      throw new RangeError('all frames must share dimensions');
    }
    if (!Number.isFinite(frame.weight) || frame.weight < 0) {
      throw new TypeError(`frame[${index}].weight must be a non-negative number`);
    }
    weightSum += frame.weight;
  }
  if (Math.abs(weightSum - 1) > 1e-6) {
    throw new RangeError('frame weights must sum to 1');
  }

  const output = new Uint8ClampedArray(pixelCount * 4);
  for (let pixel = 0; pixel < pixelCount; pixel += 1) {
    const offset = pixel * 4;
    let alpha = 0;
    let red = 0;
    let green = 0;
    let blue = 0;

    for (const frame of frames) {
      const source = frame.data;
      const sourceAlpha = source[offset + 3] * frame.weight;
      alpha += sourceAlpha;
      red += source[offset] * sourceAlpha;
      green += source[offset + 1] * sourceAlpha;
      blue += source[offset + 2] * sourceAlpha;
    }

    if (alpha > 0) {
      output[offset] = red / alpha;
      output[offset + 1] = green / alpha;
      output[offset + 2] = blue / alpha;
      output[offset + 3] = Math.min(255, alpha);
    }
  }

  return { data: output, width, height };
}

/**
 * Fill RGB of fully transparent pixels from nearby opaque pixels. This keeps
 * bilinear filtering from pulling black out of the padding when a photograph
 * is scaled down. Alpha is never modified.
 *
 * @returns {number} number of pixels whose RGB was filled
 */
export function decontaminateTransparentColors(data, width, height, passes = 2) {
  if (!data || data.length !== width * height * 4) {
    throw new RangeError('RGBA data length does not match its dimensions');
  }
  const pixelCount = width * height;
  const filled = new Set();
  let changed = 0;

  for (let pass = 0; pass < passes; pass += 1) {
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const pixel = y * width + x;
        const offset = pixel * 4;
        if (data[offset + 3] !== 0 || filled.has(pixel)) continue;

        let red = 0;
        let green = 0;
        let blue = 0;
        let samples = 0;
        for (const [nx, ny] of [[x - 1, y], [x + 1, y], [x, y - 1], [x, y + 1]]) {
          if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
          const neighbor = ny * width + nx;
          if (data[neighbor * 4 + 3] === 0 && !filled.has(neighbor)) continue;
          red += data[neighbor * 4];
          green += data[neighbor * 4 + 1];
          blue += data[neighbor * 4 + 2];
          samples += 1;
        }

        if (samples > 0) {
          data[offset] = Math.round(red / samples);
          data[offset + 1] = Math.round(green / samples);
          data[offset + 2] = Math.round(blue / samples);
          filled.add(pixel);
          changed += 1;
        }
      }
    }
  }

  return changed;
}

/**
 * Diagnostic-only straight-alpha average. Keeps the RGB of transparent pixels
 * (usually black) in the mix, which is exactly the halo we must avoid. Never
 * use this for the scene composite; it exists so the proof page can show the
 * broken result side by side.
 */
export function blendStraightAlpha(frames) {
  if (!Array.isArray(frames) || frames.length === 0) {
    throw new TypeError('blendStraightAlpha requires at least one frame');
  }
  const first = frames[0];
  assertImageData(first, 'frame[0]');
  const width = first.width;
  const height = first.height;
  let weightSum = 0;

  for (let index = 0; index < frames.length; index += 1) {
    const frame = frames[index];
    assertImageData(frame, `frame[${index}]`);
    if (frame.width !== width || frame.height !== height) {
      throw new RangeError('all frames must share dimensions');
    }
    if (!Number.isFinite(frame.weight) || frame.weight < 0) {
      throw new TypeError(`frame[${index}].weight must be a non-negative number`);
    }
    weightSum += frame.weight;
  }
  if (Math.abs(weightSum - 1) > 1e-6) {
    throw new RangeError('frame weights must sum to 1');
  }

  const output = new Uint8ClampedArray(width * height * 4);
  for (let offset = 0; offset < output.length; offset += 4) {
    let red = 0;
    let green = 0;
    let blue = 0;
    let alpha = 0;
    for (const frame of frames) {
      const source = frame.data;
      red += source[offset] * frame.weight;
      green += source[offset + 1] * frame.weight;
      blue += source[offset + 2] * frame.weight;
      alpha += source[offset + 3] * frame.weight;
    }
    output[offset] = red;
    output[offset + 1] = green;
    output[offset + 2] = blue;
    output[offset + 3] = alpha;
  }

  return { data: output, width, height };
}

/**
 * Axis-aligned bounds of pixels whose alpha is at least `threshold`.
 * Returns coordinates in image pixels or null when the image is empty.
 */
export function alphaBounds(data, width, height, threshold = 1) {
  if (!data || data.length !== width * height * 4) {
    throw new RangeError('RGBA data length does not match its dimensions');
  }
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 255) {
    throw new RangeError('alpha threshold must be between 0 and 255');
  }

  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (data[(y * width + x) * 4 + 3] >= threshold) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  if (maxX < 0) return null;
  return {
    x: minX,
    y: minY,
    width: maxX - minX + 1,
    height: maxY - minY + 1,
  };
}
