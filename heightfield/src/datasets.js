// Self-generated verification height fields.
//
// Three deterministic datasets exercise the failure modes that matter for
// shallow bas-relief review:
//
//   steps   - sharp vertical step edges at several heights, a negative
//             trench, and a no-data hole. Tests edge classification, signed
//             (negative) relief and the no-data/background distinction.
//   ridges  - thin ridges of 1, 2 and 3 grid cells with heights near the
//             noise floor, plus a wider rounded ridge. Tests whether narrow
//             lettering-like features survive sampling and cast shadows.
//   grazing - a low ramp with engraved (negative) text strokes and tiny
//             bumps. Built for grazing-angle light runs where long shadows
//             sweep across nearly flat ground.
//
// The generators are pure and seeded (mulberry32), so byte-identical fields
// come out of every run - the repeatability check in the test suite relies
// on that.

import { mulberry32 } from './math.js';
import { createHeightField } from './heightfield.js';

const DEFAULTS = Object.freeze({
  width: 192,
  height: 144,
  physicalWidthMm: 120,
  physicalHeightMm: 90,
  amplitudeMm: 8,
});

function blankGrid(width, height) {
  const values = new Float32Array(width * height);
  const mask = new Uint8Array(width * height).fill(1);
  return { values, mask };
}

function addNoise(values, mask, seed, amplitude) {
  const random = mulberry32(seed);
  for (let i = 0; i < values.length; i += 1) {
    if (mask[i] !== 1) continue;
    values[i] += (random() - 0.5) * 2 * amplitude;
  }
}

export function generateSteps(options = {}) {
  const { width, height, physicalWidthMm, physicalHeightMm, amplitudeMm } = { ...DEFAULTS, ...options };
  const { values, mask } = blankGrid(width, height);
  const baseLevel = 0.05;
  values.fill(baseLevel);

  // Three plateaus of increasing height; their left edges are the step
  // faces oblique light should rake across.
  const bands = [
    { x0: Math.floor(width * 0.18), x1: Math.floor(width * 0.42), level: 0.35 },
    { x0: Math.floor(width * 0.46), x1: Math.floor(width * 0.70), level: 0.62 },
    { x0: Math.floor(width * 0.74), x1: Math.floor(width * 0.92), level: 0.88 },
  ];
  for (let y = Math.floor(height * 0.12); y < Math.floor(height * 0.88); y += 1) {
    for (const band of bands) {
      for (let x = band.x0; x < band.x1; x += 1) {
        values[y * width + x] = band.level;
      }
    }
  }

  // A negative trench: legitimate below-zero relief, distinct from no-data.
  const trenchY0 = Math.floor(height * 0.58);
  const trenchY1 = Math.floor(height * 0.80);
  for (let y = trenchY0; y < trenchY1; y += 1) {
    for (let x = Math.floor(width * 0.18); x < Math.floor(width * 0.42); x += 1) {
      values[y * width + x] = -0.3;
    }
  }

  // A rectangular no-data hole inside the image (a missing scan patch).
  const holeX0 = Math.floor(width * 0.50);
  const holeY0 = Math.floor(height * 0.62);
  for (let y = holeY0; y < holeY0 + 14; y += 1) {
    for (let x = holeX0; x < holeX0 + 20; x += 1) {
      mask[y * width + x] = 0;
    }
  }

  addNoise(values, mask, 20261125, 0.004);
  return createHeightField({
    width,
    height,
    values,
    mask,
    signed: true,
    physicalWidthMm,
    physicalHeightMm,
    amplitudeMm,
    source: 'generated:steps',
    metadata: { dataset: 'steps', seed: 20261125 },
  });
}

function setRidge(values, width, x, y0, y1, heightLevel, profile) {
  for (let y = y0; y <= y1; y += 1) {
    let level = heightLevel;
    if (profile === 'rounded') {
      const t = (y - y0) / Math.max(1, y1 - y0);
      level = heightLevel * Math.sin(Math.PI * t);
    }
    values[y * width + x] = Math.max(values[y * width + x], level);
  }
}

export function generateRidges(options = {}) {
  const { width, height, physicalWidthMm, physicalHeightMm, amplitudeMm } = { ...DEFAULTS, ...options };
  const { values, mask } = blankGrid(width, height);
  values.fill(0.02);

  // Vertical thin ridges 1, 2 and 3 cells wide, only 6-9% of full amplitude:
  // these stand in for fine engraved lettering strokes.
  const specs = [
    { x: Math.floor(width * 0.20), thickness: 1, level: 0.09 },
    { x: Math.floor(width * 0.38), thickness: 2, level: 0.08 },
    { x: Math.floor(width * 0.56), thickness: 3, level: 0.07 },
  ];
  const y0 = Math.floor(height * 0.15);
  const y1 = Math.floor(height * 0.85);
  for (const spec of specs) {
    for (let dx = 0; dx < spec.thickness; dx += 1) {
      setRidge(values, width, spec.x + dx, y0, y1, spec.level, 'flat');
    }
  }

  // A wider rounded ridge gives the shading a smooth normal field to test
  // against, and a horizontal thin ridge joins the vertical ones near the top
  // so corner/overlap behavior is exercised.
  const centerX = Math.floor(width * 0.78);
  for (let dx = -6; dx <= 6; dx += 1) {
    setRidge(values, width, centerX + dx, y0, y1, 0.22, 'rounded');
  }
  const joinY = Math.floor(height * 0.22);
  for (let x = specs[0].x; x <= specs[2].x + 2; x += 1) {
    values[joinY * width + x] = Math.max(values[joinY * width + x], 0.075);
  }

  // One isolated no-data column region: background must not swallow it and it
  // must not read as a shadow.
  const patchX = Math.floor(width * 0.66);
  for (let y = Math.floor(height * 0.6); y < Math.floor(height * 0.78); y += 1) {
    for (let x = patchX; x < patchX + 4; x += 1) {
      mask[y * width + x] = 0;
    }
  }

  addNoise(values, mask, 20261126, 0.002);
  return createHeightField({
    width,
    height,
    values,
    mask,
    signed: true,
    physicalWidthMm,
    physicalHeightMm,
    amplitudeMm,
    source: 'generated:ridges',
    metadata: { dataset: 'ridges', seed: 20261126 },
  });
}

// Distance from (x, y) to a line segment, in grid cells.
function distanceToSegment(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const lengthSquared = dx * dx + dy * dy || 1;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lengthSquared));
  const closestX = ax + t * dx;
  const closestY = ay + t * dy;
  return Math.hypot(px - closestX, py - closestY);
}

export function generateGrazing(options = {}) {
  const { width, height, physicalWidthMm, physicalHeightMm, amplitudeMm } = { ...DEFAULTS, ...options };
  const { values, mask } = blankGrid(width, height);

  // Gentle ramp rising from 0.02 to 0.18 left to right - nearly flat, so
  // grazing light produces long, uninterrupted shadow runs.
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      values[y * width + x] = 0.02 + 0.16 * (x / (width - 1));
    }
  }

  // Engraved lettering-like strokes: negative-width lines at -0.12, drawn as
  // a stylized "F" plus an underline, all thin enough to challenge sampling.
  const strokes = [
    [0.16, 0.25, 0.16, 0.75],
    [0.16, 0.25, 0.34, 0.25],
    [0.16, 0.50, 0.30, 0.50],
    [0.42, 0.75, 0.78, 0.75],
  ].map(([ax, ay, bx, by]) => [
    ax * width, ay * height, bx * width, by * height,
  ]);
  const strokeRadius = 1.15;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let engraved = 0;
      for (const [ax, ay, bx, by] of strokes) {
        const distance = distanceToSegment(x, y, ax, ay, bx, by);
        if (distance <= strokeRadius) {
          const falloff = 1 - distance / strokeRadius;
          engraved = Math.min(engraved, -0.12 * (0.5 + 0.5 * falloff));
        }
      }
      values[y * width + x] += engraved;
    }
  }

  // Tiny positive bumps (2 cells, 3% amplitude) on the right half to show
  // how even sub-millimetre relief casts under low elevation light.
  const bumpCenters = [
    [0.55, 0.28], [0.66, 0.40], [0.78, 0.22], [0.86, 0.52],
  ];
  for (const [cx, cy] of bumpCenters) {
    const bx = Math.round(cx * width);
    const by = Math.round(cy * height);
    for (let dy = -1; dy <= 1; dy += 1) {
      for (let dx = -1; dx <= 1; dx += 1) {
        const x = bx + dx;
        const y = by + dy;
        if (x < 0 || y < 0 || x >= width || y >= height) continue;
        const falloff = 1 - Math.hypot(dx, dy) / Math.SQRT2;
        values[y * width + x] += 0.035 * falloff;
      }
    }
  }

  // One narrow, tall enough ridge (3 cells wide, ~12% amplitude) running in
  // y: under grazing light its shadow stretches many cells across the nearly
  // flat ground, the signature case for the review panel.
  const barX = Math.round(width * 0.46);
  const barY0 = Math.round(height * 0.18);
  const barY1 = Math.round(height * 0.62);
  for (let y = barY0; y <= barY1; y += 1) {
    for (let dx = -1; dx <= 1; dx += 1) {
      const falloff = 1 - Math.abs(dx) / 2;
      values[y * width + barX + dx] += 0.12 * falloff;
    }
  }

  // A missing patch in a corner region that still sits inside the border.
  const edge = 5;
  for (let y = edge; y < edge + 8; y += 1) {
    for (let x = edge; x < edge + 8; x += 1) {
      mask[y * width + x] = 0;
    }
  }

  addNoise(values, mask, 20261127, 0.0015);
  return createHeightField({
    width,
    height,
    values,
    mask,
    signed: true,
    physicalWidthMm,
    physicalHeightMm,
    amplitudeMm,
    source: 'generated:grazing',
    metadata: { dataset: 'grazing', seed: 20261127 },
  });
}

export const DATASET_GENERATORS = Object.freeze({
  steps: generateSteps,
  ridges: generateRidges,
  grazing: generateGrazing,
});
