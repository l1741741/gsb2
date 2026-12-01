// Deterministic self-generated height-map datasets for edge and
// repeatability verification. Every generator is a pure function of its
// dimensions/seed so repeated runs produce byte-identical 16-bit maps.
//
// Semantic anchor: raw 32768 (zeroNorm 0.5, spanMm 8) is the reference plane
// z = 0. Values above it are raised relief; values below are negative
// (recessed); 65535 is the no-data sentinel.

import { createField } from './field.js';

export const ZERO_RAW = 32768;
export const NODATA_RAW = 65535;

/** Deterministic integer hash -> [0, 1), no Math.random (reproducible). */
export function hash01(i, j, seed = 1) {
  let h = (Math.imul(i + 1, 374761393) + Math.imul(j + 1, 668265263) + Math.imul(seed, 2246822519)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

/**
 * Deterministic one-sided micro grain: adds 0..amplitude raw levels only.
 * Keeping the grain non-negative means the reference plane stays at/above
 * the zero anchor, so only the deliberately carved features read as
 * "negative height" in the classification view. The per-sample variation
 * still gives the shaded surface a plaster-like grain.
 */
function withNoise(raw, nx, ny, amplitude, seed) {
  if (amplitude <= 0) return;
  for (let j = 0; j < ny; j += 1) {
    for (let i = 0; i < nx; i += 1) {
      const k = j * nx + i;
      if (raw[k] === NODATA_RAW) continue;
      raw[k] = Math.max(0, Math.min(65535, raw[k] + Math.round(hash01(i, j, seed) * amplitude)));
    }
  }
}

/**
 * Dataset 1 — 台阶 (staircase terraces).
 * Six terraces ascending along +X with crisp risers, a recessed negative
 * trench near the left edge, and a no-data patch punched through the top
 * terrace. Exercises sharp edges, negative classification and holes.
 */
export function generateSteps(options = {}) {
  const nx = options.nx ?? 240;
  const ny = options.ny ?? 160;
  const raw = new Uint16Array(nx * ny).fill(ZERO_RAW);
  withNoise(raw, nx, ny, 90, 11);

  const startX = 18;
  const terraceWidth = 34;
  const terraceCount = 6;
  for (let j = 0; j < ny; j += 1) {
    for (let i = 0; i < nx; i += 1) {
      const k = j * nx + i;
      if (i >= startX && i < startX + terraceCount * terraceWidth) {
        const level = Math.min(terraceCount - 1, Math.floor((i - startX) / terraceWidth));
        raw[k] = ZERO_RAW + 1800 + level * 3200;
      }
    }
  }

  // Recessed trench (negative height) close to the left image edge.
  for (let j = 30; j < 130; j += 1) {
    for (let i = 2; i < 15; i += 1) {
      raw[j * nx + i] = ZERO_RAW - 8500;
    }
  }

  // No-data patch on the highest terrace.
  for (let j = 18; j < 39; j += 1) {
    for (let i = 196; i < 215; i += 1) {
      raw[j * nx + i] = NODATA_RAW;
    }
  }

  withNoise(raw, nx, ny, 70, 23);
  return createField({
    name: 'steps-台阶',
    nx, ny, raw,
    physicalWidthMm: 120,
    physicalHeightMm: 80,
    nodataRaw: NODATA_RAW,
    source: 'generated-steps',
  });
}

/**
 * Dataset 2 — 细脊 (fine ridges).
 * Thirteen narrow ridges running along Y (1-5 sample cross sections),
 * shallow negative grooves between them, and a no-data patch crossing the
 * lower ridges. Exercises thin-feature sampling and repeatability.
 */
export function generateRidges(options = {}) {
  const nx = options.nx ?? 320;
  const ny = options.ny ?? 200;
  const raw = new Uint16Array(nx * ny).fill(ZERO_RAW);
  withNoise(raw, nx, ny, 55, 37);

  // Shallow negative grooves (one sample wide) at regular pitch.
  for (let k = 0; k < 14; k += 1) {
    const i = 12 + k * 22;
    if (i >= nx) continue;
    for (let j = 6; j < ny - 6; j += 1) {
      raw[j * nx + i] = ZERO_RAW - 2600;
    }
  }

  // Fine ridges with triangular cross sections; every third ridge is narrower.
  for (let r = 0; r < 13; r += 1) {
    const center = 24 + r * 22;
    const narrow = r % 3 === 2;
    for (let j = 4; j < ny - 4; j += 1) {
      for (let d = -2; d <= 2; d += 1) {
        const i = center + d;
        if (i < 0 || i >= nx) continue;
        const k = j * nx + i;
        if (raw[k] === NODATA_RAW) continue;
        const add = narrow
          ? (d === 0 ? 8200 : d === 1 || d === -1 ? 2600 : 0)
          : (d === 0 ? 7200 : Math.abs(d) === 1 ? 3600 : 1100);
        raw[k] = Math.min(65534, raw[k] + add);
      }
    }
  }

  // No-data patch across the lower part of the ridges.
  for (let j = 150; j < 171; j += 1) {
    for (let i = 60; i < 79; i += 1) {
      raw[j * nx + i] = NODATA_RAW;
    }
  }

  return createField({
    name: 'ridges-细脊',
    nx, ny, raw,
    physicalWidthMm: 160,
    physicalHeightMm: 100,
    nodataRaw: NODATA_RAW,
    source: 'generated-ridges',
  });
}

// Compact 5x7 bitmap font for the label test word. Only the glyphs needed for
// "LABEL" are included; each row is a 5-char string of '#' and '.'.
const FONT_5X7 = {
  L: [
    '#....',
    '#....',
    '#....',
    '#....',
    '#....',
    '#....',
    '#####',
  ],
  A: [
    '.###.',
    '#...#',
    '#...#',
    '#####',
    '#...#',
    '#...#',
    '#...#',
  ],
  B: [
    '####.',
    '#...#',
    '#...#',
    '####.',
    '#...#',
    '#...#',
    '####.',
  ],
  E: [
    '#####',
    '#....',
    '#....',
    '####.',
    '#....',
    '#....',
    '#####',
  ],
  ' ': [
    '.....',
    '.....',
    '.....',
    '.....',
    '.....',
    '.....',
    '.....',
  ],
};

/**
 * Dataset 3 — 低角度入射 (low-angle raking light label).
 * A raised "LABEL" word (the exhibition label stand-in), a recessed rule line
 * beneath it, and a no-data corner patch. Designed to be lit at ~9 degrees so
 * the letter strokes cast long, readable shadows.
 */
export function generateLowAngleLabel(options = {}) {
  const nx = options.nx ?? 360;
  const ny = options.ny ?? 150;
  const word = options.word ?? 'LABEL';
  const scale = options.glyphScale ?? 8;
  const raw = new Uint16Array(nx * ny).fill(ZERO_RAW);
  withNoise(raw, nx, ny, 45, 51);

  const glyphW = 5 * scale;
  const glyphH = 7 * scale;
  const spacing = scale;
  const wordWidth = word.length * glyphW + (word.length - 1) * spacing;
  const x0 = Math.floor((nx - wordWidth) / 2);
  const y0 = Math.floor((ny - glyphH) / 2) - 6;

  const strokeRaw = ZERO_RAW + 14500;
  let cursorX = x0;
  for (const ch of word) {
    const glyph = FONT_5X7[ch] ?? FONT_5X7[' '];
    for (let gy = 0; gy < 7; gy += 1) {
      for (let gx = 0; gx < 5; gx += 1) {
        if (glyph[gy][gx] !== '#') continue;
        for (let sy = 0; sy < scale; sy += 1) {
          for (let sx = 0; sx < scale; sx += 1) {
            const i = cursorX + gx * scale + sx;
            const j = y0 + gy * scale + sy;
            if (i >= 0 && i < nx && j >= 0 && j < ny) raw[j * nx + i] = strokeRaw;
          }
        }
      }
    }
    cursorX += glyphW + spacing;
  }

  // Recessed rule line below the word (negative height feature).
  const ruleY0 = y0 + glyphH + 10;
  for (let j = ruleY0; j < ruleY0 + 3; j += 1) {
    for (let i = x0 + 6; i < x0 + wordWidth - 6; i += 1) {
      if (j >= 0 && j < ny && i >= 0 && i < nx) raw[j * nx + i] = ZERO_RAW - 3800;
    }
  }

  // No-data patch in the upper-right corner region.
  for (let j = 8; j < 22; j += 1) {
    for (let i = nx - 32; i < nx - 10; i += 1) {
      raw[j * nx + i] = NODATA_RAW;
    }
  }

  return createField({
    name: 'lowangle-label-低角度文字',
    nx, ny, raw,
    physicalWidthMm: 180,
    physicalHeightMm: 70,
    nodataRaw: NODATA_RAW,
    source: 'generated-lowangle',
  });
}

export const DATASET_SPECS = Object.freeze([
  {
    id: 'steps',
    label: '台阶',
    description: '六级台阶 + 负高度沟槽 + 无数据补丁',
    generate: generateSteps,
    recommended: {
      physicalWidthMm: 120, physicalHeightMm: 80, spanMm: 8, zeroNorm: 0.5, heightScale: 1,
      lightAzDeg: 0, lightElDeg: 28, ambient: 0.42,
      camAzDeg: -22, camElDeg: 50, zoom: 1,
    },
  },
  {
    id: 'ridges',
    label: '细脊',
    description: '13 条细脊 + 负向浅槽 + 无数据区',
    generate: generateRidges,
    recommended: {
      physicalWidthMm: 160, physicalHeightMm: 100, spanMm: 8, zeroNorm: 0.5, heightScale: 1,
      lightAzDeg: 0, lightElDeg: 18, ambient: 0.42,
      camAzDeg: -24, camElDeg: 52, zoom: 1,
    },
  },
  {
    id: 'lowangle',
    label: '低角度文字',
    description: 'LABEL 凸起字 + 凹线，9° 掠射光',
    generate: generateLowAngleLabel,
    recommended: {
      physicalWidthMm: 180, physicalHeightMm: 70, spanMm: 8, zeroNorm: 0.5, heightScale: 1,
      lightAzDeg: 18, lightElDeg: 9, ambient: 0.4,
      camAzDeg: -18, camElDeg: 48, zoom: 1,
    },
  },
]);

export function generateDataset(id, options) {
  const spec = DATASET_SPECS.find((d) => d.id === id);
  if (!spec) throw new RangeError(`unknown dataset: ${id}`);
  return spec.generate(options);
}
