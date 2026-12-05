// Seeded, tileable value noise for the water ripple texture. Pure JS so the
// exact texture can be regenerated and verified in tests.

export function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function smooth(t) {
  return t * t * (3 - 2 * t);
}

// Generate a size x size tileable fBm value-noise texture as bytes. Each
// octave uses a lattice whose period divides `size` and wraps modulo the
// period, so the texture repeats seamlessly in both directions.
export function generateTileableNoise({ size = 128, periods = [16, 32, 64], seed = 7 } = {}) {
  if (!Number.isInteger(size) || size <= 0) throw new RangeError('size must be a positive integer');
  const rand = mulberry32(seed);
  const out = new Float32Array(size * size);
  let ampSum = 0;
  periods.forEach((period, octave) => {
    if (!Number.isInteger(period) || period <= 0 || size % period !== 0) {
      throw new RangeError(`octave period ${period} must be a positive divisor of size ${size}`);
    }
    const amp = 1 / 2 ** (octave + 1);
    ampSum += amp;
    const lattice = new Float32Array(period * period);
    for (let i = 0; i < lattice.length; i += 1) lattice[i] = rand();
    for (let y = 0; y < size; y += 1) {
      const gy = (y / size) * period;
      const y0 = Math.floor(gy) % period;
      const y1 = (y0 + 1) % period;
      const fy = smooth(gy - Math.floor(gy));
      for (let x = 0; x < size; x += 1) {
        const gx = (x / size) * period;
        const x0 = Math.floor(gx) % period;
        const x1 = (x0 + 1) % period;
        const fx = smooth(gx - Math.floor(gx));
        const a = lattice[y0 * period + x0];
        const b = lattice[y0 * period + x1];
        const c = lattice[y1 * period + x0];
        const d = lattice[y1 * period + x1];
        out[y * size + x] += amp * ((a * (1 - fx) + b * fx) * (1 - fy) + (c * (1 - fx) + d * fx) * fy);
      }
    }
  });
  const bytes = new Uint8Array(size * size);
  for (let i = 0; i < out.length; i += 1) {
    bytes[i] = Math.round(Math.min(1, Math.max(0, out[i] / ampSum)) * 255);
  }
  return bytes;
}
