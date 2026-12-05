// Pure grid math for the water-flow proof scene. No DOM/WebGL in this file so
// it can be unit-tested in Node and reused by the WebGL renderer.
//
// Conventions:
// - Grids are row-major, row 0 is the TOP row on screen. +x is right, +y is
//   down (increasing row). Flow vectors use the same frame.
// - Scalar grid: { width, height, data: Float32Array(w*h) }.
// - Flow grid:   { width, height, data: Float32Array(w*h*2) } as (vx, vy).

function validateDims(width, height) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new RangeError(`grid dimensions must be positive integers, got ${width}x${height}`);
  }
}

function clamp(value, lo, hi) {
  return value < lo ? lo : value > hi ? hi : value;
}

export function createScalarGrid(width, height, fill = 0) {
  validateDims(width, height);
  const data = new Float32Array(width * height);
  if (fill !== 0) data.fill(fill);
  return { width, height, data };
}

export function createFlowGrid(width, height) {
  validateDims(width, height);
  return { width, height, data: new Float32Array(width * height * 2) };
}

export function flowAt(flow, col, row) {
  const i = (row * flow.width + col) * 2;
  return [flow.data[i], flow.data[i + 1]];
}

export function setFlowAt(flow, col, row, vx, vy) {
  const i = (row * flow.width + col) * 2;
  flow.data[i] = vx;
  flow.data[i + 1] = vy;
}

// Bilinear sample of a scalar grid. u/v are fractions in [0,1] over the grid
// extent (v=0 is the top row). Cell-center convention, clamped at the border.
// Continuous everywhere, so adjacent cells never produce a whole-cell break.
export function sampleScalar(grid, u, v) {
  const x = clamp(u, 0, 1) * grid.width - 0.5;
  const y = clamp(v, 0, 1) * grid.height - 0.5;
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fx = x - x0;
  const fy = y - y0;
  const x1 = clamp(x0 + 1, 0, grid.width - 1);
  const y1 = clamp(y0 + 1, 0, grid.height - 1);
  const cx0 = clamp(x0, 0, grid.width - 1);
  const cy0 = clamp(y0, 0, grid.height - 1);
  const d = grid.data;
  const w = grid.width;
  const a = d[cy0 * w + cx0];
  const b = d[cy0 * w + x1];
  const c = d[y1 * w + cx0];
  const e = d[y1 * w + x1];
  return (a * (1 - fx) + b * fx) * (1 - fy) + (c * (1 - fx) + e * fx) * fy;
}

// Bilinear sample of a flow grid, returns [vx, vy].
export function sampleFlow(flow, u, v) {
  const x = clamp(u, 0, 1) * flow.width - 0.5;
  const y = clamp(v, 0, 1) * flow.height - 0.5;
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fx = x - x0;
  const fy = y - y0;
  const x1 = clamp(x0 + 1, 0, flow.width - 1);
  const y1 = clamp(y0 + 1, 0, flow.height - 1);
  const cx0 = clamp(x0, 0, flow.width - 1);
  const cy0 = clamp(y0, 0, flow.height - 1);
  const d = flow.data;
  const w = flow.width;
  const read = (c, r) => [(r * w + c) * 2, (r * w + c) * 2 + 1];
  const [a0, a1] = read(cx0, cy0);
  const [b0, b1] = read(x1, cy0);
  const [c0, c1] = read(cx0, y1);
  const [e0, e1] = read(x1, y1);
  const mix = (p, q, r2, s) =>
    (d[p] * (1 - fx) + d[q] * fx) * (1 - fy) + (d[r2] * (1 - fx) + d[s] * fx) * fy;
  return [mix(a0, b0, c0, e0), mix(a1, b1, c1, e1)];
}

export function maxSpeed(flow) {
  let max = 0;
  for (let i = 0; i < flow.data.length; i += 2) {
    const s = Math.hypot(flow.data[i], flow.data[i + 1]);
    if (s > max) max = s;
  }
  return max;
}

// Encode a flow grid into RGB bytes for a texture: r/g hold vx/vy remapped
// from [-max, max] into [0, 255]; b is unused. max=0 encodes all-neutral.
export function encodeFlow(flow, max) {
  const out = new Uint8Array(flow.width * flow.height * 3);
  const scale = max > 0 ? 1 / max : 0;
  for (let i = 0, j = 0; i < flow.data.length; i += 2, j += 3) {
    out[j] = Math.round((clamp(flow.data[i] * scale, -1, 1) * 0.5 + 0.5) * 255);
    out[j + 1] = Math.round((clamp(flow.data[i + 1] * scale, -1, 1) * 0.5 + 0.5) * 255);
    out[j + 2] = 0;
  }
  return out;
}

// Encode a scalar grid into bytes, normalized by `max` (values <= 0 become 0).
export function encodeScalar(grid, max) {
  const out = new Uint8Array(grid.width * grid.height);
  const scale = max > 0 ? 1 / max : 0;
  for (let i = 0; i < grid.data.length; i += 1) {
    out[i] = Math.round(clamp(grid.data[i] * scale, 0, 1) * 255);
  }
  return out;
}

// Parse an imported grid JSON document. Scalar grids take a flat number array
// of length w*h; flow grids (components=2) take a flat array of length 2*w*h
// or an array of [vx, vy] pairs of length w*h.
export function parseGridJson(text, components = 1) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new SyntaxError('grid file is not valid JSON');
  }
  if (!doc || typeof doc !== 'object') throw new TypeError('grid file must be a JSON object');
  const { width, height, data } = doc;
  validateDims(width, height);
  const count = width * height * components;
  let flat;
  if (components === 2 && Array.isArray(data) && data.length === width * height
      && data.every((p) => Array.isArray(p) && p.length === 2)) {
    flat = data.flat();
  } else {
    flat = data;
  }
  if (!Array.isArray(flat) || flat.length !== count
      || !flat.every((v) => Number.isFinite(v))) {
    throw new TypeError(
      `grid data must be ${count} finite numbers for a ${width}x${height} grid with ${components} component(s)`,
    );
  }
  return { width, height, data: Float32Array.from(flat) };
}

// 4-neighbour distance (in cells) from each water cell to the nearest dry
// cell. Water cells touching land get 1. Used for shore-depth falloff.
export function shoreDistance(mask) {
  const { width, height, data } = mask;
  const dist = new Float32Array(width * height);
  const queue = [];
  for (let row = 0; row < height; row += 1) {
    for (let col = 0; col < width; col += 1) {
      const i = row * width + col;
      if (data[i] <= 0) continue;
      const nearLand = [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dc, dr]) => {
        const c = col + dc;
        const r = row + dr;
        return c < 0 || r < 0 || c >= width || r >= height || data[r * width + c] <= 0;
      });
      if (nearLand) {
        dist[i] = 1;
        queue.push(i);
      }
    }
  }
  for (let head = 0; head < queue.length; head += 1) {
    const i = queue[head];
    const col = i % width;
    const row = (i - col) / width;
    for (const [dc, dr] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const c = col + dc;
      const r = row + dr;
      if (c < 0 || r < 0 || c >= width || r >= height) continue;
      const j = r * width + c;
      if (data[j] > 0 && dist[j] === 0) {
        dist[j] = dist[i] + 1;
        queue.push(j);
      }
    }
  }
  return dist;
}

// --- Sample scenes ---------------------------------------------------------

// River with a single bend and a recirculation eddy on the inner bank just
// downstream of the bend apex.
export function generateBendSample({ width = 120, height = 80 } = {}) {
  validateDims(width, height);
  const mask = createScalarGrid(width, height);
  const depth = createScalarGrid(width, height);
  const flow = createFlowGrid(width, height);
  const maxDepth = 3;
  const halfWidth = height * 0.16;
  const amp = height * 0.2;
  const baseSpeed = 1;
  const centerY = (x) => height / 2 + amp * Math.sin((Math.PI * x) / (width - 1));
  const centerSlope = (x) => amp * (Math.PI / (width - 1)) * Math.cos((Math.PI * x) / (width - 1));
  // Eddy centre: inner (lower) bank, downstream of the bend apex.
  const eddyX = width * 0.66;
  const eddyY = centerY(eddyX) + halfWidth * 0.55;
  const sigma = halfWidth * 0.85;
  const circulation = (0.9 * baseSpeed) / (sigma * Math.exp(-0.5));

  for (let row = 0; row < height; row += 1) {
    for (let col = 0; col < width; col += 1) {
      const i = row * width + col;
      const d = Math.abs(row - centerY(col));
      if (d > halfWidth) continue;
      mask.data[i] = 1;
      const frac = 1 - (d / halfWidth) ** 2;
      depth.data[i] = maxDepth * frac;
      const slope = centerSlope(col);
      const inv = 1 / Math.hypot(1, slope);
      const speed = baseSpeed * (0.35 + 0.65 * frac);
      let vx = inv * speed;
      let vy = slope * inv * speed;
      // Recirculation vortex: tangential velocity with a Gaussian-ring
      // profile peaking at r = sigma with magnitude ~0.9 * baseSpeed.
      const rx = col - eddyX;
      const ry = row - eddyY;
      const r = Math.hypot(rx, ry);
      if (r > 1e-6) {
        const vt = circulation * r * Math.exp(-(r * r) / (2 * sigma * sigma));
        // Sign chosen so the bank-side branch flows upstream (against +x).
        vx += (-ry / r) * vt;
        vy += (rx / r) * vt;
      }
      setFlowAt(flow, col, row, vx, vy);
    }
  }
  return { name: 'bend', mask, depth, flow, depthMax: maxDepth };
}

// Still pond: zero flow everywhere, bowl-shaped depth.
export function generatePondSample({ width = 72, height = 72 } = {}) {
  validateDims(width, height);
  const mask = createScalarGrid(width, height);
  const depth = createScalarGrid(width, height);
  const flow = createFlowGrid(width, height);
  const maxDepth = 2.5;
  const cx = (width - 1) / 2;
  const cy = (height - 1) / 2;
  const radius = Math.min(width, height) * 0.38;
  for (let row = 0; row < height; row += 1) {
    for (let col = 0; col < width; col += 1) {
      const i = row * width + col;
      const r = Math.hypot(col - cx, row - cy);
      if (r > radius) continue;
      mask.data[i] = 1;
      depth.data[i] = maxDepth * (1 - (r / radius) ** 2);
    }
  }
  return { name: 'pond', mask, depth, flow, depthMax: maxDepth };
}

// Lake with an isolated inner island. The island's top edge is separated from
// the lake's top edge by exactly one water cell, and a land jetty leaves a
// one-cell-wide water channel against the island's left side. The scene keeps
// a dry outer rim, so the outer edge and the island share the same mask path.
export function generateIslandSample({ width = 96, height = 72 } = {}) {
  validateDims(width, height);
  const mask = createScalarGrid(width, height);
  const depth = createScalarGrid(width, height);
  const flow = createFlowGrid(width, height);
  const maxDepth = 2;
  const lake = { x0: 8, y0: 10, x1: width - 9, y1: height - 9 };
  const island = { x0: 40, y0: lake.y0 + 1, x1: 52, y1: lake.y0 + 10 };
  const jetty = { x0: lake.x0, y0: 30, x1: island.x0 - 2, y1: 36 };
  for (let row = 0; row < height; row += 1) {
    for (let col = 0; col < width; col += 1) {
      const i = row * width + col;
      const inLake = col >= lake.x0 && col <= lake.x1 && row >= lake.y0 && row <= lake.y1;
      const inIsland = col >= island.x0 && col <= island.x1 && row >= island.y0 && row <= island.y1;
      const inJetty = col >= jetty.x0 && col <= jetty.x1 && row >= jetty.y0 && row <= jetty.y1;
      if (inLake && !inIsland && !inJetty) mask.data[i] = 1;
    }
  }
  const dist = shoreDistance(mask);
  for (let i = 0; i < mask.data.length; i += 1) {
    if (mask.data[i] <= 0) continue;
    depth.data[i] = maxDepth * clamp(dist[i] / 8, 0.12, 1);
    const col = i % width;
    const row = (i - col) / width;
    setFlowAt(flow, col, row, 0.6, 0.15);
  }
  return { name: 'island', mask, depth, flow, depthMax: maxDepth, island, jetty, lake };
}

export const SAMPLES = {
  bend: generateBendSample,
  pond: generatePondSample,
  island: generateIslandSample,
};
