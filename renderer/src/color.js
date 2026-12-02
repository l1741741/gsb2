// 颜色度量：相对亮度、WCAG 对比度、亮度直方图/分位数、盒式模糊。
// 全部为纯函数，Node 与浏览器共用。

/** sRGB 通道(0..255) -> 线性光(0..1)。 */
export function srgbChannelToLinear(channel) {
  const c = channel / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

/** WCAG 相对亮度 Y(0..1)。 */
export function relativeLuminance(r, g, b) {
  return 0.2126 * srgbChannelToLinear(r)
    + 0.7152 * srgbChannelToLinear(g)
    + 0.0722 * srgbChannelToLinear(b);
}

/** Rec.709 亮度(0..1，伽马域)，用于色调映射坐标。 */
export function luma709(r, g, b) {
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
}

/** WCAG 对比度比值（1..21）。 */
export function contrastRatio(lumaA, lumaB) {
  const light = Math.max(lumaA, lumaB);
  const dark = Math.min(lumaA, lumaB);
  return (light + 0.05) / (dark + 0.05);
}

export function contrastRatioRgb(a, b) {
  return contrastRatio(relativeLuminance(...a), relativeLuminance(...b));
}

/**
 * 对一组亮度值建 256 桶直方图（亮度域 0..1）。
 * values 为 ArrayLike<number>；可传 stride/offset 或直接传数组。
 */
export function buildLumaHistogram(values) {
  const hist = new Uint32Array(256);
  const count = values.length;
  for (let i = 0; i < count; i += 1) {
    const y = values[i];
    let bin = Math.floor(y * 256);
    if (bin < 0) bin = 0;
    else if (bin > 255) bin = 255;
    hist[bin] += 1;
  }
  return { hist, count };
}

/** 从直方图取分位数，返回亮度 0..1（桶中心）。q ∈ [0,1]。 */
export function quantileFromHistogram(hist, count, q) {
  if (count <= 0) return 0.5;
  const target = Math.min(count - 1, Math.max(0, Math.floor(q * count)));
  let cumulative = 0;
  for (let bin = 0; bin < 256; bin += 1) {
    cumulative += hist[bin];
    if (cumulative > target) return (bin + 0.5) / 256;
  }
  return 1;
}

/** 直接对数值数组取分位数（小样本/探针用），返回排序后插值。 */
export function quantile(values, q) {
  if (values.length === 0) return 0.5;
  const sorted = Array.from(values).sort((a, b) => a - b);
  const pos = clamp01(q) * (sorted.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] * (hi - pos) + sorted[hi] * (pos - lo);
}

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/**
 * 可分离盒式模糊（边缘按边界像素复制），返回新 Float32Array。
 * radius 为半径（窗口宽 2r+1）；radius<=0 时原样返回。
 */
export function boxBlur(values, width, height, radius) {
  const r = Math.max(0, Math.floor(radius));
  if (r === 0 || width < 2 || height < 2) return Float32Array.from(values);
  const horizontal = new Float32Array(width * height);
  const prefix = new Float64Array(width + 1);

  // 水平方向：每行用前缀和做滑动窗口
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    prefix[0] = 0;
    for (let x = 0; x < width; x += 1) prefix[x + 1] = prefix[x] + values[row + x];
    for (let x = 0; x < width; x += 1) {
      const x0 = Math.max(0, x - r);
      const x1 = Math.min(width - 1, x + r);
      horizontal[row + x] = (prefix[x1 + 1] - prefix[x0]) / (x1 - x0 + 1);
    }
  }

  // 垂直方向：每列用前缀和
  const result = new Float32Array(width * height);
  const colPrefix = new Float64Array(height + 1);
  for (let x = 0; x < width; x += 1) {
    colPrefix[0] = 0;
    for (let y = 0; y < height; y += 1) colPrefix[y + 1] = colPrefix[y] + horizontal[y * width + x];
    for (let y = 0; y < height; y += 1) {
      const y0 = Math.max(0, y - r);
      const y1 = Math.min(height - 1, y + r);
      result[y * width + x] = (colPrefix[y1 + 1] - colPrefix[y0]) / (y1 - y0 + 1);
    }
  }
  return result;
}

/** 统计一个矩形框内不透明像素的相对亮度数组（供分位数/对比度度量）。 */
export function collectLumaInRect(data, width, rect, { alphaThreshold = 128 } = {}) {
  const x0 = Math.max(0, Math.floor(rect.x));
  const y0 = Math.max(0, Math.floor(rect.y));
  const x1 = Math.min(width, Math.ceil(rect.x + rect.width));
  const y1 = Math.min((data.length / 4 / width) | 0, Math.ceil(rect.y + rect.height));
  const lumas = [];
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const i = (y * width + x) * 4;
      if (data[i + 3] < alphaThreshold) continue;
      lumas.push(relativeLuminance(data[i], data[i + 1], data[i + 2]));
    }
  }
  return lumas;
}
