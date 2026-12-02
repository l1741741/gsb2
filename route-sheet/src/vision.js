// Color vision deficiency simulation.
//
// Protanopia/deuteranopia/tritanopia use the Machado, Oliveira & Fernandes
// (2009) severity-1 matrices, which operate on linearized sRGB channels.
// Achromatopsia removes chroma and keeps relative luminance.
//
// Reference: G. M. Machado, M. M. Oliveira, L. A. F. Fernandes,
// "A Physiologically-based Model for Simulation of Color Vision Deficiency",
// IEEE TVCG 15(6), 2009, supplemental tables.

import { linearToSrgb, parseColor, rgbToHex, srgbToLinear } from './color.js';

export const VISION_MODES = Object.freeze(['normal', 'protanopia', 'deuteranopia', 'tritanopia', 'achromatopsia']);

const MACHADO_MATRICES = Object.freeze({
  // Machado 2009, Table 1f (protanopia, severity 1.0)
  protanopia: [
    [0.152286, 1.052583, -0.204868],
    [0.114503, 0.786281, 0.099216],
    [-0.003882, -0.048116, 1.051998],
  ],
  // Table 2f (deuteranopia, severity 1.0)
  deuteranopia: [
    [0.367322, 0.860646, -0.227968],
    [0.280085, 0.672501, 0.047413],
    [-0.01182, 0.04294, 0.968881],
  ],
  // Table 3f (tritanopia, severity 1.0)
  tritanopia: [
    [1.255528, -0.076749, -0.178779],
    [-0.078411, 0.930809, 0.147602],
    [0.004733, 0.691367, 0.3039],
  ],
});

export function simulateRgb(color, mode) {
  const rgb = typeof color === 'string' ? parseColor(color) : color;
  if (mode === 'normal') return { ...rgb };
  if (mode === 'achromatopsia') {
    const y = 0.2126 * srgbToLinear(rgb.r) + 0.7152 * srgbToLinear(rgb.g) + 0.0722 * srgbToLinear(rgb.b);
    const channel = linearToSrgb(y);
    return { r: channel, g: channel, b: channel };
  }
  const matrix = MACHADO_MATRICES[mode];
  if (!matrix) throw new RangeError(`unknown vision mode "${mode}"`);
  const linear = [srgbToLinear(rgb.r), srgbToLinear(rgb.g), srgbToLinear(rgb.b)];
  const out = matrix.map((row) => row[0] * linear[0] + row[1] * linear[1] + row[2] * linear[2]);
  // CVD matrices can push extreme colors slightly outside the sRGB gamut;
  // clamp in linear space before converting back.
  const clamped = out.map((channel) => Math.min(1, Math.max(0, channel)));
  return {
    r: linearToSrgb(clamped[0]),
    g: linearToSrgb(clamped[1]),
    b: linearToSrgb(clamped[2]),
  };
}

export function simulateHex(color, mode) {
  return rgbToHex(simulateRgb(color, mode));
}
