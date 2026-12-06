/**
 * Pure view maths: world (track) coordinates to canvas pixels and back.
 *
 * Track coordinates are metres with +y up, canvas pixels have +y down, so the
 * projection flips y. Keeping this out of the canvas code makes the unit
 * verification (hover readout, scale bar) and the camera testable under Node.
 */

import type { Vec2 } from './track.js';

export interface Bounds {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

export interface Camera {
  /** Pixels per track unit. */
  readonly scale: number;
  /** Canvas position of world origin. */
  readonly offsetX: number;
  readonly offsetY: number;
}

export const MIN_SCALE = 0.02;
export const MAX_SCALE = 200;

export function fitCamera(bounds: Bounds, width: number, height: number, padding = 40): Camera {
  if (!(width > 0) || !(height > 0)) throw new RangeError('canvas size must be positive');
  const worldWidth = Math.max(bounds.maxX - bounds.minX, 1e-6);
  const worldHeight = Math.max(bounds.maxY - bounds.minY, 1e-6);
  const usableWidth = Math.max(width - padding * 2, 1);
  const usableHeight = Math.max(height - padding * 2, 1);
  const scale = Math.min(usableWidth / worldWidth, usableHeight / worldHeight);
  // Centre the track in the canvas.
  const offsetX = width / 2 - ((bounds.minX + bounds.maxX) / 2) * scale;
  const offsetY = height / 2 + ((bounds.minY + bounds.maxY) / 2) * scale;
  return { scale, offsetX, offsetY };
}

export function worldToScreen(camera: Camera, point: Vec2): { x: number; y: number } {
  return {
    x: camera.offsetX + point.x * camera.scale,
    y: camera.offsetY - point.y * camera.scale,
  };
}

export function screenToWorld(camera: Camera, x: number, y: number): Vec2 {
  return {
    x: (x - camera.offsetX) / camera.scale,
    y: (camera.offsetY - y) / camera.scale,
  };
}

/** Zoom keeping the track point under the cursor fixed on screen. */
export function zoomAt(camera: Camera, x: number, y: number, factor: number): Camera {
  const scale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, camera.scale * factor));
  const anchor = screenToWorld(camera, x, y);
  return {
    scale,
    offsetX: x - anchor.x * scale,
    offsetY: y + anchor.y * scale,
  };
}

export function pan(camera: Camera, dx: number, dy: number): Camera {
  return { scale: camera.scale, offsetX: camera.offsetX + dx, offsetY: camera.offsetY + dy };
}

/** Choose a 1-2-5 style scale bar length for the current zoom. */
export function chooseScaleBar(scale: number, targetPixels = 100): { world: number; pixels: number } {
  const raw = targetPixels / scale;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const candidates = [1, 2, 5, 10].map((step) => step * magnitude);
  let best = candidates[0]!;
  for (const candidate of candidates) {
    if (Math.abs(candidate - raw) < Math.abs(best - raw)) best = candidate;
  }
  return { world: best, pixels: best * scale };
}

/** Width of the driving corridor used for drawing, from the locate distance. */
export function corridorWidth(locateDistance: number): number {
  return locateDistance;
}

/**
 * The nearest point on the screen-space polyline, used to read progress from
 * a hover. Returns null when the pointer is farther than `maxPixels`.
 */
export function nearestOnPolyline(
  points: readonly { x: number; y: number }[],
  x: number,
  y: number,
  maxPixels = 12,
): { index: number; distance: number; x: number; y: number } | null {
  let best: { index: number; distance: number; x: number; y: number } | null = null;
  for (let i = 0; i < points.length - 1; i += 1) {
    const a = points[i]!;
    const b = points[i + 1]!;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const lengthSq = dx * dx + dy * dy;
    const t = lengthSq === 0 ? 0 : Math.max(0, Math.min(1, ((x - a.x) * dx + (y - a.y) * dy) / lengthSq));
    const px = a.x + dx * t;
    const py = a.y + dy * t;
    const d = Math.hypot(x - px, y - py);
    if (d < maxPixels && (!best || d < best.distance)) best = { index: i, distance: d, x: px, y: py };
  }
  return best;
}
