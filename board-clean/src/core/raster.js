// 光栅数据基础类型与转换。
// 核心处理全部使用 Float32 的三通道 RGB（取值 0..255），
// 便于在同一套代码里同时被 Node CLI 与浏览器标注台复用。

export function createRaster8(width, height, channels = 3, fill = 0) {
  const data = new Uint8Array(width * height * channels);
  if (fill !== 0) data.fill(fill);
  return { width, height, channels, data };
}

export function createFloatRGB(width, height) {
  return { width, height, data: new Float32Array(width * height * 3) };
}

/**
 * 把解码后的 PNG 像素（channels 1/2/3/4，Uint8 或 Uint8Clamped）
 * 归一化为 Float32 RGB。带 alpha 时按白色纸底合成（扫描件一般不透明）。
 */
export function toFloatRGB(image) {
  const { width, height, channels, data } = image;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new TypeError('image width/height must be positive integers');
  }
  if (![1, 2, 3, 4].includes(channels)) {
    throw new TypeError(`unsupported channel count: ${channels}`);
  }
  const out = createFloatRGB(width, height);
  const dst = out.data;
  const pixelCount = width * height;
  for (let p = 0; p < pixelCount; p += 1) {
    const si = p * channels;
    const di = p * 3;
    let r;
    let g;
    let b;
    let alpha = 255;
    if (channels === 1) {
      r = g = b = data[si];
    } else if (channels === 2) {
      r = g = b = data[si];
      alpha = data[si + 1];
    } else if (channels === 3) {
      r = data[si];
      g = data[si + 1];
      b = data[si + 2];
    } else {
      r = data[si];
      g = data[si + 1];
      b = data[si + 2];
      alpha = data[si + 3];
    }
    if (alpha < 255) {
      const a = alpha / 255;
      // 与白纸合成：扫描内容之外的透明区域视为纸张。
      r = r * a + 255 * (1 - a);
      g = g * a + 255 * (1 - a);
      b = b * a + 255 * (1 - a);
    }
    dst[di] = r;
    dst[di + 1] = g;
    dst[di + 2] = b;
  }
  return out;
}

/** Float32 RGB → 8bit RGB 光栅（四舍五入并钳制）。 */
export function toRaster8(rgb) {
  const { width, height, data } = rgb;
  const out = createRaster8(width, height, 3);
  const dst = out.data;
  for (let i = 0; i < data.length; i += 1) {
    const v = Math.round(data[i]);
    dst[i] = v < 0 ? 0 : v > 255 ? 255 : v;
  }
  return out;
}

/** 8bit RGB 光栅 → Float32 RGB。 */
export function raster8ToFloat(raster) {
  const out = createFloatRGB(raster.width, raster.height);
  out.data.set(raster.data);
  return out;
}

export function lumaAt(rgb, x, y) {
  const i = (y * rgb.width + x) * 3;
  return 0.2126 * rgb.data[i] + 0.7152 * rgb.data[i + 1] + 0.0722 * rgb.data[i + 2];
}

/** Rec.601 亮度平面（Float32，0..255）。 */
export function lumaPlane(rgb) {
  const { width, height, data } = rgb;
  const out = new Float32Array(width * height);
  for (let p = 0; p < width * height; p += 1) {
    const i = p * 3;
    out[p] = 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
  }
  return out;
}

export function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

export function clamp01(v) {
  return clamp(v, 0, 1);
}

export function lerp(a, b, t) {
  return a + (b - a) * t;
}

/** 支持 edge0 > edge1 的反向 smoothstep。 */
export function smoothstep(edge0, edge1, x) {
  if (edge0 === edge1) return x < edge0 ? 0 : 1;
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

export function mulberry32(seed) {
  let a = seed >>> 0;
  return function random() {
    a += 0x6d2b79f5;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
