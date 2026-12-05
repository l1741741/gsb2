// Normal-map generation and sampling. Maps are plain { width, height, data }
// RGBA buffers so they work both in Node (asset generation, tests) and in the
// browser (texture upload). Image row 0 is the TOP of the image; OBJ-style
// texture coordinate v = 1 corresponds to row 0 (same convention as WebGL
// with UNPACK_FLIP_Y_WEBGL = true).

function wrap01(x) {
  const f = x - Math.floor(x);
  return f < 0 ? f + 1 : f;
}

export function createFlatNormalMap(size = 64) {
  const data = new Uint8Array(size * size * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = 128;
    data[i + 1] = 128;
    data[i + 2] = 255;
    data[i + 3] = 255;
  }
  return { width: size, height: size, data };
}

// Slanted ridge heightfield: a triangle wave along a rotated direction, so
// the grooves alternate raised/lowered ("高低纹") along a slant.
export function ridgeHeightField({ frequency = 6, angle = Math.PI / 6 } = {}) {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  return (u, v) => {
    const t = (u * c + v * s) * frequency;
    const f = t - Math.floor(t);
    return f < 0.5 ? f * 2 : 2 - f * 2;
  };
}

// Convert a heightfield h(u, v) into a tangent-space normal map.
export function heightToNormalMap(size, heightFn, strength = 2.5) {
  const data = new Uint8Array(size * size * 4);
  const step = 1 / size;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const u = (x + 0.5) / size;
      const vv = (y + 0.5) / size;
      const gx = (heightFn(u + step, vv) - heightFn(u - step, vv)) / 2;
      const gy = (heightFn(u, vv + step) - heightFn(u, vv - step)) / 2;
      const inv = 1 / Math.hypot(gx * strength, gy * strength, 1);
      const nx = -gx * strength * inv;
      const ny = -gy * strength * inv;
      const nz = inv;
      const i = (y * size + x) * 4;
      data[i] = Math.round((nx * 0.5 + 0.5) * 255);
      data[i + 1] = Math.round((ny * 0.5 + 0.5) * 255);
      data[i + 2] = Math.round((nz * 0.5 + 0.5) * 255);
      data[i + 3] = 255;
    }
  }
  return { width: size, height: size, data };
}

// Bilinear sample of a normal map at (u, v) with wrapping. Returns the
// tangent-space normal in [-1, 1]; flipGreen applies the DirectX-style
// Y- interpretation.
export function sampleNormalMap(map, u, v, { flipGreen = false } = {}) {
  const { width, height, data } = map;
  const x = wrap01(u) * width - 0.5;
  const y = (1 - wrap01(v)) * height - 0.5;
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fx = x - x0;
  const fy = y - y0;
  let r = 0;
  let g = 0;
  let b = 0;
  for (let dy = 0; dy <= 1; dy += 1) {
    for (let dx = 0; dx <= 1; dx += 1) {
      const tx = ((x0 + dx) % width + width) % width;
      const ty = ((y0 + dy) % height + height) % height;
      const w = (dx === 0 ? 1 - fx : fx) * (dy === 0 ? 1 - fy : fy);
      const i = (ty * width + tx) * 4;
      r += data[i] * w;
      g += data[i + 1] * w;
      b += data[i + 2] * w;
    }
  }
  const ts = [r / 255 * 2 - 1, g / 255 * 2 - 1, b / 255 * 2 - 1];
  if (flipGreen) ts[1] = -ts[1];
  return ts;
}
