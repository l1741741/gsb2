// Bundled sample: a checkerboard-and-grey-bar mural, a wall-space artwork
// rectangle, and two projectors whose quads partly overlap, with projector B
// deliberately keystoned (slanted).

import { boundsOfQuads } from './geometry.js';

export const SAMPLE_ARTWORK = Object.freeze({ x: 0, y: 0, width: 2400, height: 1200 });

export const SAMPLE_RIG = Object.freeze({
  artwork: { ...SAMPLE_ARTWORK },
  projectors: [
    {
      name: 'A',
      resolution: { width: 1920, height: 1080 },
      // A nearly square-on machine; its right edge sits inside B's footprint.
      quad: [
        { x: 40, y: 40 },
        { x: 1420, y: 70 },
        { x: 1400, y: 1120 },
        { x: 20, y: 1090 },
      ],
    },
    {
      name: 'B',
      resolution: { width: 1920, height: 1080 },
      // B is strongly keystoned (slanted) and only partly overlaps A.
      quad: [
        { x: 1250, y: 300 },
        { x: 2470, y: 30 },
        { x: 2380, y: 930 },
        { x: 1030, y: 1170 },
      ],
    },
  ],
});

// The sample wall is the measured bounding box of both quads plus a margin, so
// the "not covered" overlay shows real empty wall, not an arbitrary rectangle.
export function sampleWallBounds(marginMm = 60) {
  const bounds = boundsOfQuads(SAMPLE_RIG.projectors.map((p) => p.quad));
  return {
    x: bounds.x - marginMm,
    y: bounds.y - marginMm,
    width: bounds.width + marginMm * 2,
    height: bounds.height + marginMm * 2,
  };
}

// Deterministic sample mural at 2400 × 1200 (one pixel per wall millimetre of
// the artwork rectangle): checker squares register geometry, horizontal grey
// bands check brightness region by region, and thin diagonal rules make any
// pixel-grid mismatch across the overlap obvious.
export function generateSampleMural(width = 2400, height = 1200) {
  const data = new Uint8ClampedArray(width * height * 4);
  const checker = 120;
  const greyBands = [32, 64, 96, 128, 160, 192, 224, 248];
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = (y * width + x) * 4;
      let r;
      let g;
      let b;
      const band = y < height * 0.5
        ? Math.floor((y / (height * 0.5)) * greyBands.length)
        : -1;
      if (band >= 0) {
        const level = greyBands[Math.min(greyBands.length - 1, band)];
        r = level;
        g = level;
        b = level;
        // Light grid lines inside the grey bars keep straightness checkable.
        if (x % 240 < 3) {
          r = 230;
          g = 190;
          b = 90;
        }
      } else {
        const cx = Math.floor(x / checker);
        const cy = Math.floor(y / checker);
        const light = (cx + cy) % 2 === 0;
        if (light) {
          r = 236;
          g = 232;
          b = 220;
        } else {
          r = 36;
          g = 52;
          b = 66;
        }
      }
      // Diagonal rules: two thin lines in contrasting colours.
      const d1 = Math.abs((x * 2 + y * 3) % 520 - 260);
      const d2 = Math.abs((x * 3 - y * 2 + 2000) % 640 - 320);
      if (d1 < 3) { r = 220; g = 60; b = 40; }
      if (d2 < 3) { r = 40; g = 170; b = 120; }
      data[index] = r;
      data[index + 1] = g;
      data[index + 2] = b;
      data[index + 3] = 255;
    }
  }
  return { width, height, data };
}

// Flat grey test image (uniform level) for brightness checks.
export function generateGreyMural(width = 1024, height = 1024, level = 160) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = level;
    data[i + 1] = level;
    data[i + 2] = level;
    data[i + 3] = 255;
  }
  return { width, height, data };
}

// Vertical grey-ramp test image (0..255 left to right).
export function generateGreyRampMural(width = 1024, height = 512) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const level = Math.round((x / (width - 1)) * 255);
      const index = (y * width + x) * 4;
      data[index] = level;
      data[index + 1] = level;
      data[index + 2] = level;
      data[index + 3] = 255;
    }
  }
  return { width, height, data };
}
