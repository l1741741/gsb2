// 高度场：把 8 位 RGBA 像素解释为带物理单位的高度，并记录无数据点。
//
// 高度值只从 RGB 亮度（Rec. 709 luma）取得；Alpha 仅用于判定该格是否有效，
// 透明像素的 RGB 不会被任何有效像素的梯度计算读取（见 normalmap.js）。

export const DEFAULT_ALPHA_THRESHOLD = 128;

// Rec. 709 luma，与 sRGB 图像常见的亮度权重一致。
export function luma(r, g, b) {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

// 选项：
//   heightRange: [min, max] 物理高度（与 physicalSize 同单位，如 mm），对应灰度 0..255
//   alphaThreshold: 低于该 Alpha 值的像素视为无数据点
// 返回 { width, height, values: Float32Array, valid: Uint8Array, min, max }
export function decodeHeightfield({ width, height, rgba }, options = {}) {
  const [min, max] = options.heightRange ?? [0, 1];
  if (!Number.isFinite(min) || !Number.isFinite(max)) {
    throw new TypeError('heightRange 必须是两个有限数值 [min, max]');
  }
  if (!(max > min)) {
    throw new RangeError('heightRange 的 max 必须严格大于 min');
  }
  const threshold = options.alphaThreshold ?? DEFAULT_ALPHA_THRESHOLD;
  const count = width * height;
  const values = new Float32Array(count);
  const valid = new Uint8Array(count);
  let validCount = 0;
  for (let i = 0; i < count; i += 1) {
    const p = i * 4;
    if (rgba[p + 3] >= threshold) {
      valid[i] = 1;
      validCount += 1;
      const gray = luma(rgba[p], rgba[p + 1], rgba[p + 2]);
      values[i] = min + (gray / 255) * (max - min);
    } else {
      values[i] = 0; // 占位值；valid=0 时任何梯度都不会把它当作采样
    }
  }
  if (validCount === 0) {
    throw new Error('高度图没有任何有效像素（全部低于 Alpha 阈值），无法生成法线');
  }
  return { width, height, values, valid, min, max };
}

// 把高度场重新编码为灰度 RGBA（无效格 Alpha=0），用于生成验证图形与调试导出。
export function encodeGrayHeightfield(field) {
  const { width, height, values, valid, min, max } = field;
  const rgba = new Uint8ClampedArray(width * height * 4);
  const span = max - min;
  for (let i = 0; i < width * height; i += 1) {
    const p = i * 4;
    if (!valid[i]) {
      rgba[p] = 0;
      rgba[p + 1] = 0;
      rgba[p + 2] = 0;
      rgba[p + 3] = 0;
      continue;
    }
    const gray = Math.round(((values[i] - min) / span) * 255);
    rgba[p] = gray;
    rgba[p + 1] = gray;
    rgba[p + 2] = gray;
    rgba[p + 3] = 255;
  }
  return { width, height, rgba };
}
