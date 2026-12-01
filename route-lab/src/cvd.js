// 颜色科学：色觉异常模拟矩阵（Machado et al. 2009, 100% 严重度）、
// WCAG 对比度与 sRGB->Lab ΔE76。全部纯函数、零依赖。

export const SIM_MODES = [
  { id: 'normal', label: '正常色觉', short: '正常' },
  { id: 'protanopia', label: '红色盲 Protanopia', short: '红盲' },
  { id: 'deuteranopia', label: '绿色盲 Deuteranopia', short: '绿盲' },
  { id: 'tritanopia', label: '蓝色盲 Tritanopia', short: '蓝盲' },
  { id: 'grayscale', label: '灰度（消色检查）', short: '灰度' },
];

export const SIM_LABEL = Object.fromEntries(SIM_MODES.map((m) => [m.id, m.label]));

// 3x3 RGB 模拟矩阵（作用于 0..255 gamma 编码 RGB，与主流 CVD 模拟工具一致）
export const CVD_MATRICES = {
  protanopia: [
    [0.152286, 1.052583, -0.204868],
    [0.114503, 0.786281, 0.099216],
    [-0.003882, -0.048116, 1.051998],
  ],
  deuteranopia: [
    [0.367322, 0.860646, -0.227968],
    [0.280085, 0.672501, 0.047413],
    [-0.011820, 0.042940, 0.968881],
  ],
  tritanopia: [
    [1.255528, -0.076749, -0.178779],
    [-0.078411, 0.930809, 0.147602],
    [0.004733, 0.691367, 0.303900],
  ],
  grayscale: [
    [0.299, 0.587, 0.114],
    [0.299, 0.587, 0.114],
    [0.299, 0.587, 0.114],
  ],
};

export function hexToRgb(hex) {
  let h = String(hex).trim().replace('#', '');
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  if (!/^[0-9a-fA-F]{6}$/.test(h)) {
    throw new TypeError(`非法颜色值: ${hex}`);
  }
  return [
    parseInt(h.slice(0, 2), 16),
    parseInt(h.slice(2, 4), 16),
    parseInt(h.slice(4, 6), 16),
  ];
}

export function rgbToHex([r, g, b]) {
  const c = (v) => {
    const n = Math.round(Math.min(255, Math.max(0, v)));
    return n.toString(16).padStart(2, '0');
  };
  return `#${c(r)}${c(g)}${c(b)}`;
}

export function simulateRgb(rgb, mode) {
  if (mode === 'normal' || !CVD_MATRICES[mode]) return [...rgb];
  const m = CVD_MATRICES[mode];
  return [
    m[0][0] * rgb[0] + m[0][1] * rgb[1] + m[0][2] * rgb[2],
    m[1][0] * rgb[0] + m[1][1] * rgb[1] + m[1][2] * rgb[2],
    m[2][0] * rgb[0] + m[2][1] * rgb[1] + m[2][2] * rgb[2],
  ];
}

export function simulateHex(hex, mode) {
  return rgbToHex(simulateRgb(hexToRgb(hex), mode));
}

// 生成 SVG feColorMatrix 的 20 个 values（含保持 alpha 的第四行）
export function cvdFilterValues(mode) {
  const m = CVD_MATRICES[mode];
  if (!m) return null;
  const rows = [...m.map((row) => [...row, 0, 0]), [0, 0, 0, 1, 0]];
  return rows.flat().map((v) => Number(v.toFixed(6))).join(' ');
}

function srgbChannelToLinear(c) {
  const v = c / 255;
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

export function rgbToLab(hex) {
  const [r, g, b] = hexToRgb(hex).map(srgbChannelToLinear);
  // sRGB -> XYZ (D65)
  const X = 0.4124564 * r + 0.3575761 * g + 0.1804375 * b;
  const Y = 0.2126729 * r + 0.7151522 * g + 0.0721719 * b;
  const Z = 0.0193339 * r + 0.1191926 * g + 0.9503041 * b;
  const Xn = 0.95047;
  const Yn = 1.0;
  const Zn = 1.08883;
  const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const fx = f(X / Xn);
  const fy = f(Y / Yn);
  const fz = f(Z / Zn);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

// CIE76 ΔE：越小越难靠颜色区分
export function deltaE76(hexA, hexB) {
  const [L1, a1, b1] = rgbToLab(hexA);
  const [L2, a2, b2] = rgbToLab(hexB);
  return Math.hypot(L1 - L2, a1 - a2, b1 - b2);
}

// 两种颜色在指定色觉模拟下的 ΔE
export function simulatedDeltaE(hexA, hexB, mode) {
  return deltaE76(simulateHex(hexA, mode), simulateHex(hexB, mode));
}

function relativeLuminance(hex) {
  const [r, g, b] = hexToRgb(hex).map(srgbChannelToLinear);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

// WCAG 对比度 1..21
export function contrastRatio(hexA, hexB) {
  const la = relativeLuminance(hexA);
  const lb = relativeLuminance(hexB);
  const [hi, lo] = la >= lb ? [la, lb] : [lb, la];
  return (hi + 0.05) / (lo + 0.05);
}
