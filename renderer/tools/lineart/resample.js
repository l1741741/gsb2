// Separable Kaiser-windowed resampling.
//
// Weights are normalised over the taps that land inside the source, so odd and
// non-integer ratios preserve total energy and edge pixels are not darkened.
// Callers resample premultiplied colour, then divide alpha back out, which is
// what keeps transparent pixels from bleeding their stored RGB into the result.

const KERNEL_SUPPORT = 4;
const BESSEL_ITERATIONS = 32;

function besselI0(x) {
  let sum = 1;
  let term = 1;
  const half = x / 2;
  for (let k = 1; k < BESSEL_ITERATIONS; k += 1) {
    term *= (half / k) * (half / k);
    sum += term;
    if (term < 1e-12 * sum) break;
  }
  return sum;
}

export function buildKernel(scale, alpha = 4.5) {
  if (!Number.isFinite(scale) || scale <= 0) throw new RangeError('scale must be positive');
  if (!Number.isFinite(alpha) || alpha <= 0) throw new RangeError('kaiser alpha must be positive');
  const radius = KERNEL_SUPPORT / scale;
  const i0Alpha = besselI0(alpha);
  return {
    radius,
    weight(distance) {
      const t = distance / radius;
      if (t <= -1 || t >= 1) return 0;
      const window = besselI0(alpha * Math.sqrt(1 - t * t)) / i0Alpha;
      const argument = Math.PI * t;
      const sinc = argument === 0 ? 1 : Math.sin(argument) / argument;
      return sinc * window;
    },
  };
}

// Resamples a single float plane. `kernelX`/`kernelY` come from the horizontal
// and vertical scale factors so a non-uniform target still filters correctly.
export function resamplePlane(source, sourceWidth, sourceHeight, targetWidth, targetHeight, kernelX, kernelY) {
  if (source.length !== sourceWidth * sourceHeight) {
    throw new RangeError('plane length does not match its dimensions');
  }
  const scaleX = targetWidth / sourceWidth;
  const scaleY = targetHeight / sourceHeight;
  const horizontal = new Float32Array(sourceHeight * targetWidth);
  for (let y = 0; y < sourceHeight; y += 1) {
    const sourceRow = y * sourceWidth;
    const targetRow = y * targetWidth;
    for (let x = 0; x < targetWidth; x += 1) {
      const center = (x + 0.5) / scaleX - 0.5;
      const first = Math.max(0, Math.ceil(center - kernelX.radius));
      const last = Math.min(sourceWidth - 1, Math.floor(center + kernelX.radius));
      let sum = 0;
      let weightSum = 0;
      for (let sx = first; sx <= last; sx += 1) {
        const weight = kernelX.weight(sx - center);
        if (weight === 0) continue;
        sum += source[sourceRow + sx] * weight;
        weightSum += weight;
      }
      horizontal[targetRow + x] = weightSum === 0 ? 0 : sum / weightSum;
    }
  }
  const output = new Float32Array(targetWidth * targetHeight);
  for (let y = 0; y < targetHeight; y += 1) {
    const center = (y + 0.5) / scaleY - 0.5;
    const first = Math.max(0, Math.ceil(center - kernelY.radius));
    const last = Math.min(sourceHeight - 1, Math.floor(center + kernelY.radius));
    for (let x = 0; x < targetWidth; x += 1) {
      let sum = 0;
      let weightSum = 0;
      for (let sy = first; sy <= last; sy += 1) {
        const weight = kernelY.weight(sy - center);
        if (weight === 0) continue;
        sum += horizontal[sy * targetWidth + x] * weight;
        weightSum += weight;
      }
      output[y * targetWidth + x] = weightSum === 0 ? 0 : sum / weightSum;
    }
  }
  return output;
}
