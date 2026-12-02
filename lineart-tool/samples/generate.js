// Procedurally generated line-art samples with known ground truth.
//
// Every sample is drawn from geometry, not copied from an asset, so tests can
// assert against coordinates instead of eyeballed screenshots. All samples
// use straight-alpha RGBA and deliberately leave stale RGB under transparent
// pixels in one case to prove the tool normalises it away.

import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodePng } from '../src/png.js';

const HERE = dirname(fileURLToPath(import.meta.url));

function createCanvas(width, height) {
  return { width, height, data: new Uint8Array(width * height * 4) };
}

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/** Area coverage of a segment of half-width `halfWidth` at a point. */
function segmentDistance(px, py, ax, ay, bx, by) {
  const vx = bx - ax;
  const vy = by - ay;
  const lengthSq = vx * vx + vy * vy;
  let t = 0;
  if (lengthSq > 0) t = clamp01(((px - ax) * vx + (py - ay) * vy) / lengthSq);
  const cx = ax + vx * t;
  const cy = ay + vy * t;
  return Math.hypot(px - cx, py - cy);
}

function smoothCoverage(distance, halfWidth, feather) {
  // Hard core up to halfWidth, then a linear anti-aliased ramp of `feather`.
  if (distance <= halfWidth) return 1;
  if (distance >= halfWidth + feather) return 0;
  return 1 - (distance - halfWidth) / feather;
}

function compositePixel(canvas, x, y, r, g, b, alpha) {
  if (x < 0 || y < 0 || x >= canvas.width || y >= canvas.height) return;
  if (alpha <= 0) return;
  const p = (y * canvas.width + x) * 4;
  const srcA = clamp01(alpha);
  const dstA = canvas.data[p + 3] / 255;
  const outA = srcA + dstA * (1 - srcA);
  if (outA <= 0) return;
  canvas.data[p] = Math.round((r * srcA + canvas.data[p] * dstA * (1 - srcA)) / outA);
  canvas.data[p + 1] = Math.round((g * srcA + canvas.data[p + 1] * dstA * (1 - srcA)) / outA);
  canvas.data[p + 2] = Math.round((b * srcA + canvas.data[p + 2] * dstA * (1 - srcA)) / outA);
  canvas.data[p + 3] = Math.round(outA * 255);
}

/** Draw a hairline segment. halfWidth is in source pixels. */
export function drawLine(canvas, ax, ay, bx, by, {
  halfWidth = 0.5,
  feather = 0.75,
  color = [17, 17, 17],
  opacity = 1,
} = {}) {
  const pad = halfWidth + feather + 1;
  const minX = Math.max(0, Math.floor(Math.min(ax, bx) - pad));
  const maxX = Math.min(canvas.width - 1, Math.ceil(Math.max(ax, bx) + pad));
  const minY = Math.max(0, Math.floor(Math.min(ay, by) - pad));
  const maxY = Math.min(canvas.height - 1, Math.ceil(Math.max(ay, by) + pad));
  for (let y = minY; y <= maxY; y += 1) {
    for (let x = minX; x <= maxX; x += 1) {
      const d = segmentDistance(x + 0.5, y + 0.5, ax, ay, bx, by);
      const coverage = smoothCoverage(d, halfWidth, feather);
      if (coverage <= 0) continue;
      compositePixel(canvas, x, y, color[0], color[1], color[2], coverage * opacity);
    }
  }
}

/** Draw a wide, genuinely soft band (no hard core, gaussian falloff). */
export function drawSoftBand(canvas, ax, ay, bx, by, {
  radius = 9,
  strength = 0.5,
  color = [40, 48, 70],
} = {}) {
  const pad = radius + 2;
  const minX = Math.max(0, Math.floor(Math.min(ax, bx) - pad));
  const maxX = Math.min(canvas.width - 1, Math.ceil(Math.max(ax, bx) + pad));
  const minY = Math.max(0, Math.floor(Math.min(ay, by) - pad));
  const maxY = Math.min(canvas.height - 1, Math.ceil(Math.max(ay, by) + pad));
  const sigma = radius / 2;
  for (let y = minY; y <= maxY; y += 1) {
    for (let x = minX; x <= maxX; x += 1) {
      const d = segmentDistance(x + 0.5, y + 0.5, ax, ay, bx, by);
      const alpha = strength * Math.exp(-(d * d) / (2 * sigma * sigma));
      compositePixel(canvas, x, y, color[0], color[1], color[2], alpha);
    }
  }
}


/**
 * Sample 1 — thin diagonal hairlines on an odd canvas, crossing each other and
 * touching all four edges. One stroke has a deliberate gap so tests can prove
 * pre-broken strokes are not reported as breaks.
 */
function diagonalSample() {
  const canvas = createCanvas(451, 299);
  const width = 451;
  const height = 299;
  const inked = [];

  // Main long diagonal, 0.55 px half-width (≈1.1 px stroke).
  drawLine(canvas, 6, 8, 444, 290, { halfWidth: 0.55 });
  inked.push({ id: 'diag-main', a: [6, 8], b: [444, 290], halfWidth: 0.55 });

  // Crossing diagonal, slightly thinner.
  drawLine(canvas, 8, 270, 300, 6, { halfWidth: 0.42 });
  inked.push({ id: 'diag-cross', a: [8, 270], b: [300, 6], halfWidth: 0.42 });

  // Parallel pair 5 px apart: should stay separate, never a "break".
  drawLine(canvas, 330, 60, 440, 20, { halfWidth: 0.38 });
  drawLine(canvas, 336, 74, 446, 34, { halfWidth: 0.38 });
  inked.push({ id: 'pair-a', a: [330, 60], b: [440, 20], halfWidth: 0.38 });
  inked.push({ id: 'pair-b', a: [336, 74], b: [446, 34], halfWidth: 0.38 });

  // Deliberately broken stroke: two collinear halves with a 12 px gap.
  drawLine(canvas, 40, 200, 150, 245, { halfWidth: 0.5 });
  drawLine(canvas, 162, 250, 260, 290, { halfWidth: 0.5 });
  inked.push({ id: 'prebroken-left', a: [40, 200], b: [150, 245], halfWidth: 0.5 });
  inked.push({ id: 'prebroken-right', a: [162, 250], b: [260, 290], halfWidth: 0.5 });

  // Edge-touching near-vertical strokes at both sides.
  drawLine(canvas, 2, 20, 2, 160, { halfWidth: 0.45 });
  drawLine(canvas, width - 3, 150, width - 3, 280, { halfWidth: 0.45 });
  inked.push({ id: 'edge-left', a: [2, 20], b: [2, 160], halfWidth: 0.45 });
  inked.push({ id: 'edge-right', a: [width - 3, 150], b: [width - 3, 280], halfWidth: 0.45 });

  return {
    canvas,
    manifest: {
      id: 'diagonal',
      width,
      height,
      description: 'thin diagonal hairlines, crossings, a pre-broken stroke, edge-touching strokes',
      strokes: inked,
      intentionallyDisconnected: [{ gap: [[150, 245], [162, 250]], reason: 'drawn as two separate strokes' }],
      softAreas: [],
      suggestedTargets: [[113, 75], [120, 80], [97, 64]],
    },
  };
}

/**
 * Sample 2 — crossing hairlines on an even canvas with odd target sizes.
 */
function crossingSample() {
  const canvas = createCanvas(360, 240);
  const strokes = [];
  // Fan of 7 lines crossing a horizontal-ish center line.
  for (let i = 0; i < 7; i += 1) {
    const x = 20 + i * 50;
    drawLine(canvas, x, 12, x + 70, 228, { halfWidth: 0.45 + (i % 3) * 0.06 });
    strokes.push({ id: `fan-${i}`, a: [x, 12], b: [x + 70, 228], halfWidth: 0.45 });
  }
  drawLine(canvas, 4, 120, 356, 118, { halfWidth: 0.6 });
  drawLine(canvas, 30, 235, 330, 5, { halfWidth: 0.5 });
  strokes.push({ id: 'cross-horizontal', a: [4, 120], b: [356, 118], halfWidth: 0.6 });
  strokes.push({ id: 'cross-diagonal', a: [30, 235], b: [330, 5], halfWidth: 0.5 });
  return {
    canvas,
    manifest: {
      id: 'crossing',
      width: 360,
      height: 240,
      description: 'fan of hairlines crossed by two long strokes; every crossing is genuinely connected',
      strokes,
      intentionallyDisconnected: [],
      softAreas: [],
      suggestedTargets: [[91, 61], [90, 60], [97, 65]],
    },
  };
}

/**
 * Sample 3 — a hard hairline next to a genuinely soft band/shadow. The soft
 * band must stay identical between ordinary and protected shrinking.
 */
function softSample() {
  const canvas = createCanvas(400, 260);
  const strokes = [];
  drawLine(canvas, 20, 30, 380, 230, { halfWidth: 0.5 });
  strokes.push({ id: 'hard-diag', a: [20, 30], b: [380, 230], halfWidth: 0.5 });

  // Soft shadow band well away (> support radius at any sane setting) from
  // any hard stroke. radius 14, sigma 7 => no steep edge anywhere.
  drawSoftBand(canvas, 20, 190, 380, 70, { radius: 14, strength: 0.55 });
  const softAreas = [{ id: 'soft-band', a: [20, 190], b: [380, 70], radius: 14, strength: 0.55 }];

  // A faint soft halo around a thin line on the right, to prove the halo's
  // gradient does not become a "core" and get hardened.
  drawSoftBand(canvas, 330, 20, 390, 90, { radius: 12, strength: 0.4 });
  drawLine(canvas, 334, 22, 386, 86, { halfWidth: 0.45, opacity: 0.9 });
  strokes.push({ id: 'halo-line', a: [334, 22], b: [386, 86], halfWidth: 0.45 });
  softAreas.push({ id: 'halo', a: [330, 20], b: [390, 90], radius: 12, strength: 0.4 });

  return {
    canvas,
    manifest: {
      id: 'soft',
      width: 400,
      height: 260,
      description: 'hard hairline plus wide soft shadow bands that must not be hardened',
      strokes,
      intentionallyDisconnected: [],
      softAreas,
      suggestedTargets: [[100, 65], [80, 52], [133, 87]],
    },
  };
}

/**
 * Sample 4 — strokes hugging and running off every edge; odd source, odd and
 * even targets. Also contains a stale-RGB transparent border to verify the
 * hidden-undercolour rule.
 */
function edgeSample() {
  const canvas = createCanvas(203, 151);
  const width = 203;
  const height = 151;
  const strokes = [];
  // A rounded-corner-like frame drawn just inside the edges.
  const inset = 3;
  drawLine(canvas, inset, inset, width - inset, inset, { halfWidth: 0.48 });
  drawLine(canvas, width - inset, inset, width - inset, height - inset, { halfWidth: 0.48 });
  drawLine(canvas, width - inset, height - inset, inset, height - inset, { halfWidth: 0.48 });
  drawLine(canvas, inset, height - inset, inset, inset, { halfWidth: 0.48 });
  strokes.push({ id: 'frame', a: [inset, inset], b: [width - inset, height - inset], halfWidth: 0.48 });

  // Diagonals that actually touch the frame corners/edges.
  drawLine(canvas, 0, 0, width - 1, height - 1, { halfWidth: 0.4 });
  drawLine(canvas, width - 1, 0, 0, height - 1, { halfWidth: 0.4 });
  strokes.push({ id: 'corner-diag-a', a: [0, 0], b: [width - 1, height - 1], halfWidth: 0.4 });
  strokes.push({ id: 'corner-diag-b', a: [width - 1, 0], b: [0, height - 1], halfWidth: 0.4 });

  // Stale invisible undercolour: fill a transparent block with saturated
  // colour at alpha 0, as a naive painter export might. A correct output must
  // not contain it.
  for (let y = 90; y < 140; y += 1) {
    for (let x = 120; x < 190; x += 1) {
      const p = (y * canvas.width + x) * 4;
      if (canvas.data[p + 3] !== 0) continue;
      canvas.data[p] = 255;
      canvas.data[p + 1] = 0;
      canvas.data[p + 2] = 255;
      canvas.data[p + 3] = 0;
    }
  }

  return {
    canvas,
    manifest: {
      id: 'edge',
      width,
      height,
      description: 'strokes touching and crossing all borders, stale RGB under alpha=0',
      strokes,
      intentionallyDisconnected: [],
      softAreas: [],
      hiddenUndercolourRegion: { x: 120, y: 90, width: 70, height: 50 },
      suggestedTargets: [[61, 45], [81, 60], [101, 75]],
    },
  };
}

export function generateSamples({ outDir = HERE } = {}) {
  mkdirSync(outDir, { recursive: true });
  const manifest = [];
  const samples = [diagonalSample(), crossingSample(), softSample(), edgeSample()];
  for (const sample of samples) {
    const path = join(outDir, `${sample.manifest.id}.png`);
    // The edge sample deliberately keeps stale RGB under alpha=0 so the tool
    // can be tested against a realistically dirty export. The encoder's
    // normalisation is opt-out only for fixture generation.
    writeFileSync(path, encodePng(sample.canvas, {
      preserveTransparentRgb: sample.manifest.hiddenUndercolourRegion !== undefined,
    }));
    manifest.push(sample.manifest);
  }
  const manifestPath = join(outDir, 'manifest.json');
  writeFileSync(manifestPath, `${JSON.stringify({ generatedBy: 'lineart-tool/samples/generate.js', samples: manifest }, null, 2)}\n`);
  return { manifestPath, samples: manifest };
}

if (process.argv[1] && process.argv[1] === fileURLToPath(import.meta.url)) {
  const result = generateSamples({ outDir: process.env.LINEART_SAMPLE_DIR ?? HERE });
  console.log(`wrote ${result.samples.length} samples to ${dirname(result.manifestPath)}`);
}
