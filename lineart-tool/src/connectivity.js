// Mask helpers shared by the line-art shrinker and its QA pass.

/**
 * Hysteresis threshold an alpha/coverage map.
 *
 * Weak pixels (>= weak) are only kept when they are 8-connected - directly or
 * through other weak pixels - to at least one strong pixel (>= strong). This
 * keeps anti-aliased fringes attached to a stroke while discarding stray
 * near-transparent noise, which is what makes connectivity checks stable on
 * hand-drawn line art.
 *
 * @param {Float32Array} coverage values in 0..1
 * @param {number} width
 * @param {number} height
 * @param {{strong?:number, weak?:number}} [options]
 * @returns {{ mask: Uint8Array }}
 */
export function hysteresisMask(coverage, width, height, { strong = 0.5, weak = 0.08 } = {}) {
  const n = width * height;
  const mask = new Uint8Array(n);
  const queue = [];

  for (let i = 0; i < n; i += 1) {
    if (coverage[i] < strong) continue;
    mask[i] = 1;
    queue.push(i);
  }

  // Grow from strong seeds through 8-connected weak pixels.
  for (let head = 0; head < queue.length; head += 1) {
    const i = queue[head];
    const x = i % width;
    const y = (i / width) | 0;
    for (let dy = -1; dy <= 1; dy += 1) {
      const yy = y + dy;
      if (yy < 0 || yy >= height) continue;
      for (let dx = -1; dx <= 1; dx += 1) {
        if (dx === 0 && dy === 0) continue;
        const xx = x + dx;
        if (xx < 0 || xx >= width) continue;
        const j = yy * width + xx;
        if (mask[j] || coverage[j] < weak) continue;
        mask[j] = 1;
        queue.push(j);
      }
    }
  }

  // A stroke that is uniformly faint (no strong pixel anywhere) still counts
  // as ink when it is clearly visible. Otherwise a heavily downscaled line
  // would be classified as "not ink" rather than "ink that lost contrast".
  const seen = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) {
    if (mask[i] || coverage[i] < weak || seen[i]) continue;
    // Flood this weak-only component, record its maximum coverage.
    const component = [];
    const stack = [i];
    seen[i] = 1;
    let peak = 0;
    while (stack.length) {
      const k = stack.pop();
      component.push(k);
      peak = Math.max(peak, coverage[k]);
      const x = k % width;
      const y = (k / width) | 0;
      for (let dy = -1; dy <= 1; dy += 1) {
        const yy = y + dy;
        if (yy < 0 || yy >= height) continue;
        for (let dx = -1; dx <= 1; dx += 1) {
          if (dx === 0 && dy === 0) continue;
          const xx = x + dx;
          if (xx < 0 || xx >= width) continue;
          const j = yy * width + xx;
          if (seen[j] || mask[j] || coverage[j] < weak) continue;
          seen[j] = 1;
          stack.push(j);
        }
      }
    }
    if (peak >= strong) {
      for (const k of component) mask[k] = 1;
    }
  }

  return { mask };
}

/**
 * 8-connected component labelling.
 *
 * @param {Uint8Array} mask
 * @param {number} width
 * @param {number} height
 * @returns {{ labels: Int32Array, count: number, sizes: Int32Array }}
 */
export function labelComponents(mask, width, height) {
  const n = width * height;
  const labels = new Int32Array(n).fill(-1);
  const sizes = [];
  const stack = [];
  for (let start = 0; start < n; start += 1) {
    if (!mask[start] || labels[start] !== -1) continue;
    const id = sizes.length;
    let size = 0;
    labels[start] = id;
    stack.push(start);
    while (stack.length) {
      const i = stack.pop();
      size += 1;
      const x = i % width;
      const y = (i / width) | 0;
      for (let dy = -1; dy <= 1; dy += 1) {
        const yy = y + dy;
        if (yy < 0 || yy >= height) continue;
        for (let dx = -1; dx <= 1; dx += 1) {
          if (dx === 0 && dy === 0) continue;
          const xx = x + dx;
          if (xx < 0 || xx >= width) continue;
          const j = yy * width + xx;
          if (!mask[j] || labels[j] !== -1) continue;
          labels[j] = id;
          stack.push(j);
        }
      }
    }
    sizes.push(size);
  }
  return { labels, count: sizes.length, sizes: Int32Array.from(sizes) };
}
