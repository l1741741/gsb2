import { createRaster, setPixel } from './raster.js';

const BLACK = [0, 0, 0, 255];

function drawLine(raster, x0, y0, x1, y1, [r, g, b, a] = BLACK) {
  let x = Math.round(x0);
  let y = Math.round(y0);
  const ex = Math.round(x1);
  const ey = Math.round(y1);
  const dx = Math.abs(ex - x);
  const dy = -Math.abs(ey - y);
  const sx = x < ex ? 1 : -1;
  const sy = y < ey ? 1 : -1;
  let err = dx + dy;
  for (;;) {
    if (x >= 0 && y >= 0 && x < raster.width && y < raster.height) setPixel(raster, x, y, r, g, b, a);
    if (x === ex && y === ey) break;
    const e2 = 2 * err;
    if (e2 >= dy) { err += dy; x += sx; }
    if (e2 <= dx) { err += dx; y += sy; }
  }
}

function drawThickLine(raster, x0, y0, x1, y1, thickness, color = BLACK) {
  for (let o = 0; o < thickness; o += 1) drawLine(raster, x0 + o, y0, x1 + o, y1, color);
}

/** Single 1px diagonal stroke, inset 2px from the borders. */
export function diagonalLine(width = 64, height = 64) {
  const raster = createRaster(width, height);
  drawLine(raster, 2, 2, width - 3, height - 3);
  return raster;
}

/** Two crossing 1px diagonals (an X), inset 2px from the borders. */
export function crossLines(width = 64, height = 64) {
  const raster = createRaster(width, height);
  drawLine(raster, 2, 2, width - 3, height - 3);
  drawLine(raster, width - 3, 2, 2, height - 3);
  return raster;
}

/**
 * Semi-transparent soft-edged blob: alpha follows a smoothstep falloff from
 * the center, peaking at 200 — a stand-in for soft shading that must NOT be
 * hardened by line preservation.
 */
export function softEdgeBlob(width = 64, height = 64) {
  const raster = createRaster(width, height);
  const cx = (width - 1) / 2;
  const cy = (height - 1) / 2;
  const radius = Math.min(width, height) / 2 - 2;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const d = Math.hypot(x - cx, y - cy);
      const t = Math.min(1, Math.max(0, 1 - d / radius));
      const smooth = t * t * (3 - 2 * t);
      const a = Math.round(200 * smooth);
      if (a > 0) setPixel(raster, x, y, 0, 0, 0, a);
    }
  }
  return raster;
}

/** 1px strokes hugging all four borders plus a corner-to-corner diagonal. */
export function edgeHuggingLines(width = 64, height = 64) {
  const raster = createRaster(width, height);
  drawLine(raster, 0, 0, width - 1, 0);
  drawLine(raster, 0, height - 1, width - 1, height - 1);
  drawLine(raster, 0, 0, 0, height - 1);
  drawLine(raster, width - 1, 0, width - 1, height - 1);
  drawLine(raster, 0, 0, width - 1, height - 1);
  return raster;
}

/**
 * Composite test sheet: a soft shadow blob with thin strokes on top,
 * resembling a small line-art sprite with shading.
 */
export function lineSheet(width = 64, height = 64) {
  const raster = softEdgeBlob(width, height);
  // Shift the blob's visual center by drawing lines off-center on top.
  drawLine(raster, 4, 4, width - 5, height - 5);
  drawLine(raster, width - 5, 4, 4, height - 5);
  drawThickLine(raster, 8, height - 12, width - 9, height - 12, 2);
  drawLine(raster, 0, 8, 0, height - 9); // edge-hugging vertical stroke
  return raster;
}

/**
 * Named sample set covering even and odd dimensions, diagonal/crossing
 * strokes, semi-transparent soft edges, and border-hugging lines.
 */
export function sampleSuite() {
  return new Map([
    ['diagonal-64x64', diagonalLine(64, 64)],
    ['diagonal-63x65', diagonalLine(63, 65)],
    ['cross-64x64', crossLines(64, 64)],
    ['cross-63x65', crossLines(63, 65)],
    ['soft-edge-64x64', softEdgeBlob(64, 64)],
    ['soft-edge-63x65', softEdgeBlob(63, 65)],
    ['edge-touch-64x64', edgeHuggingLines(64, 64)],
    ['edge-touch-63x65', edgeHuggingLines(63, 65)],
    ['sheet-64x64', lineSheet(64, 64)],
    ['sheet-63x65', lineSheet(63, 65)],
  ]);
}
