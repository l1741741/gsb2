// 颜色空间与复合数学。
//
// 计算假设（README 有完整说明）：
//  - 像素值为 8-bit sRGB 编码值，归一化到 [0,1]。
//  - 两种复合模型可选：
//      srgb   —— Porter-Duff over 直接作用于编码值（绝大多数设计/浏览器
//                导出实际采用的模型，CSS/CSS-Canvas 的默认行为）；
//      linear —— 先解码到线性光再 over，再编码回 sRGB（物理正确模型）。
//  - 观测模型：C_i = over(F, B_i) = αF + (1-α)B_i，F/B/C 均在工作空间内取值。
//  - 输入按 1 LSB（1/255）均匀量化，叠加轻微压色时会偏离模型，由置信度模块标记。

// ------------------------------------------------------------ sRGB 传递函数
export function srgbToLinear(c) {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

export function linearToSrgb(c) {
  const v = Math.min(1, Math.max(0, c));
  return v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 0.4166666666666667) - 0.055;
}

/** 0..255 的 RGBA（alpha 为线性覆盖度，不做 gamma）→ 工作空间浮点 RGB，alpha 保持线性 */
export function pixelToWork(r, g, b, a, mode) {
  const ar = r / 255, ag = g / 255, ab = b / 255;
  if (mode === 'linear') {
    return [srgbToLinear(ar), srgbToLinear(ag), srgbToLinear(ab), a / 255];
  }
  return [ar, ag, ab, a / 255];
}

export function rgbToWork(rgb255, mode) {
  const [r, g, b] = rgb255;
  return pixelToWork(r, g, b, 255, mode).slice(0, 3);
}

/** 工作空间浮点 RGB → 0..255 sRGB 编码值（最近邻取整） */
export function workToByte(v, mode) {
  const enc = mode === 'linear' ? linearToSrgb(v) : v;
  return Math.round(Math.min(1, Math.max(0, enc)) * 255);
}

// ------------------------------------------------------------ 背景色解析
/**
 * 解析 #rgb / #rrggbb / r,g,b / 名称（白/黑/常见色），返回 [r,g,b] 0..255。
 */
const NAMED = {
  white: [255, 255, 255], black: [0, 0, 0],
  red: [255, 0, 0], green: [0, 128, 0], blue: [0, 0, 255],
  gray: [128, 128, 128], grey: [128, 128, 128],
  白: [255, 255, 255], 黑: [0, 0, 0], 红: [255, 0, 0], 绿: [0, 128, 0], 蓝: [0, 0, 255],
};

export function parseColor(text) {
  const s = String(text).trim().toLowerCase();
  if (NAMED[s]) return NAMED[s].slice();
  let m = s.match(/^#([0-9a-f]{3})$/);
  if (m) {
    const h = m[1];
    return [0, 1, 2].map((i) => parseInt(h[i] + h[i], 16));
  }
  m = s.match(/^#([0-9a-f]{6})$/);
  if (m) {
    const h = m[1];
    return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
  }
  m = s.match(/^(\d{1,3})[,\s]+(\d{1,3})[,\s]+(\d{1,3})$/);
  if (m) {
    const v = [1, 2, 3].map((i) => Number(m[i]));
    if (v.every((x) => x <= 255)) return v;
  }
  throw new Error(`无法解析颜色「${text}」，支持 #rrggbb、#rgb、r,g,b 或 white/black 等名称`);
}

// ------------------------------------------------------------ Porter-Duff over
/** 工作空间内的 over：返回复合色（不含 alpha） */
export function overChannel(f, a, bg) {
  return a * f + (1 - a) * bg;
}

export function compositeRgb(fRgb, alpha, bgRgb) {
  return [
    overChannel(fRgb[0], alpha, bgRgb[0]),
    overChannel(fRgb[1], alpha, bgRgb[1]),
    overChannel(fRgb[2], alpha, bgRgb[2]),
  ];
}

/**
 * 用工作空间浮点 RGBA（直色 straight alpha）与底色复合，输出 8-bit sRGB RGBA。
 */
export function recomposeToBytes(fRgb, alpha, bgRgb, mode) {
  const c = compositeRgb(fRgb, alpha, bgRgb);
  return [
    workToByte(c[0], mode),
    workToByte(c[1], mode),
    workToByte(c[2], mode),
    255,
  ];
}
