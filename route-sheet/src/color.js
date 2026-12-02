// Color science helpers: sRGB parsing, CIE Lab / CIEDE2000 difference and WCAG
// luminance contrast. No third-party packages; D65 white point throughout.

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

export function parseColor(input) {
  if (typeof input !== 'string') {
    throw new TypeError(`color must be a string, received ${typeof input}`);
  }
  const value = input.trim().toLowerCase();
  let r;
  let g;
  let b;
  const shortHex = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/.exec(value);
  const longHex = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/.exec(value);
  const rgbFn = /^rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)$/.exec(value);
  if (shortHex) {
    r = parseInt(shortHex[1] + shortHex[1], 16);
    g = parseInt(shortHex[2] + shortHex[2], 16);
    b = parseInt(shortHex[3] + shortHex[3], 16);
  } else if (longHex) {
    r = parseInt(longHex[1], 16);
    g = parseInt(longHex[2], 16);
    b = parseInt(longHex[3], 16);
  } else if (rgbFn) {
    [r, g, b] = rgbFn.slice(1, 4).map((channel) => Number(channel));
  } else {
    throw new RangeError(`unsupported color "${input}" (use #rgb, #rrggbb or rgb(r,g,b))`);
  }
  if ([r, g, b].some((channel) => channel < 0 || channel > 255)) {
    throw new RangeError(`color channels must be within 0..255: "${input}"`);
  }
  return { r, g, b };
}

export function rgbToHex({ r, g, b }) {
  const toHex = (channel) => clamp(Math.round(channel), 0, 255).toString(16).padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

export function srgbToLinear(channel) {
  const s = channel / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

export function linearToSrgb(channel) {
  const s = clamp(channel, 0, 1) <= 0.0031308
    ? 12.92 * channel
    : 1.055 * channel ** (1 / 2.4) - 0.055;
  return s * 255;
}

// CIE XYZ (D65) -> Lab
export function rgbToLab(color) {
  const { r, g, b } = typeof color === 'string' ? parseColor(color) : color;
  const [x, y, z] = [
    [0.4124564, 0.3575761, 0.1804375],
    [0.2126729, 0.7151522, 0.072175],
    [0.0193339, 0.119192, 0.9503041],
  ].map((row) => (
    row[0] * srgbToLinear(r) + row[1] * srgbToLinear(g) + row[2] * srgbToLinear(b)
  ));
  // D65 reference white
  const refs = [0.95047, 1.0, 1.08883];
  const f = (t) => (t > 216 / 24389 ? Math.cbrt(t) : (841 / 108) * t + 4 / 29);
  const fx = f(x / refs[0]);
  const fy = f(y / refs[1]);
  const fz = f(z / refs[2]);
  return { L: 116 * fy - 16, a: 500 * (fx - fy), b: 200 * (fy - fz) };
}

function degreesToRadians(deg) {
  return deg * (Math.PI / 180);
}

// CIEDE2000 color difference, Sharma et al. 2005 reference implementation.
export function deltaE2000(colorA, colorB) {
  const labA = typeof colorA === 'string' || 'r' in colorA ? rgbToLab(colorA) : colorA;
  const labB = typeof colorB === 'string' || 'r' in colorB ? rgbToLab(colorB) : colorB;
  const kL = 1;
  const kC = 1;
  const kH = 1;
  const C1 = Math.hypot(labA.a, labA.b);
  const C2 = Math.hypot(labB.a, labB.b);
  const meanC = (C1 + C2) / 2;
  const G = 0.5 * (1 - Math.sqrt(meanC ** 7 / (meanC ** 7 + 25 ** 7)));
  const a1p = (1 + G) * labA.a;
  const a2p = (1 + G) * labB.a;
  const C1p = Math.hypot(a1p, labA.b);
  const C2p = Math.hypot(a2p, labB.b);
  const h1p = C1p === 0
    ? 0
    : (Math.atan2(labA.b, a1p) * 180) / Math.PI
      + (Math.atan2(labA.b, a1p) >= 0 ? 0 : 360);
  const h2p = C2p === 0 ? 0 : (Math.atan2(labB.b, a2p) >= 0 ? Math.atan2(labB.b, a2p) * 180 / Math.PI : Math.atan2(labB.b, a2p) * 180 / Math.PI + 360);
  const dLp = labB.L - labA.L;
  const dCp = C2p - C1p;
  let dhp;
  if (C1p === 0 || C2p === 0) {
    dhp = 0;
  } else if (Math.abs(h2p - h1p) <= 180) {
    dhp = h2p - h1p;
  } else {
    dhp = h2p - h1p > 0 ? h2p - h1p - 360 : h2p - h1p + 360;
  }
  const dHp = 2 * Math.sqrt(C1p * C2p) * Math.sin(degreesToRadians(dhp / 2));
  const meanLp = (labA.L + labB.L) / 2;
  const meanCp = (C1p + C2p) / 2;
  let meanHp;
  if (C1p === 0 || C2p === 0) {
    meanHp = h1p + h2p;
  } else if (Math.abs(h1p - h2p) <= 180) {
    meanHp = (h1p + h2p) / 2;
  } else {
    meanHp = (h1p + h2p + (h1p + h2p < 360 ? 360 : -360)) / 2;
  }
  const T = 1
    + 0.17 * Math.cos(degreesToRadians(meanHp - 30))
    + 0.24 * Math.cos(degreesToRadians(2 * meanHp))
    + 0.32 * Math.cos(degreesToRadians(3 * meanHp + 6))
    - 0.2 * Math.cos(degreesToRadians(4 * meanHp - 63));
  const dTheta = 30 * Math.exp(-(((meanHp - 275) / 25) ** 2));
  const RC = 2 * Math.sqrt(meanCp ** 7 / (meanCp ** 7 + 25 ** 7));
  const SL = 1 + (0.015 * (meanLp - 50) ** 2) / Math.sqrt(20 + (meanLp - 50) ** 2);
  const SC = 1 + 0.045 * meanCp;
  const SH = 1 + 0.015 * meanCp * T;
  const RT = -Math.sin(degreesToRadians(2 * dTheta)) * RC;
  return Math.sqrt(
    (dLp / (kL * SL)) ** 2
      + (dCp / (kC * SC)) ** 2
      + (dHp / (kH * SH)) ** 2
      + RT * (dCp / (kC * SC)) * (dHp / (kH * SH)),
  );
}

// WCAG 2.x relative luminance and contrast ratio.
export function relativeLuminance(color) {
  const { r, g, b } = typeof color === 'string' ? parseColor(color) : color;
  return (
    0.2126 * srgbToLinear(r)
    + 0.7152 * srgbToLinear(g)
    + 0.0722 * srgbToLinear(b)
  );
}

export function contrastRatio(colorA, colorB) {
  const la = relativeLuminance(colorA);
  const lb = relativeLuminance(colorB);
  const lighter = Math.max(la, lb);
  const darker = Math.min(la, lb);
  return (lighter + 0.05) / (darker + 0.05);
}
