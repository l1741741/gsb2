// Physical ruler overlays.
//
// Because the camera is orthographic, one millimetre along the screen-right
// axis always spans exactly pixelsPerMm pixels. That identity holds for every
// camera azimuth/elevation and every vertical exaggeration factor: changing
// z scale never touches lateral dimensions, so the ruler remains a valid
// physical scale under all workbench settings.
//
// The ruler math lives here as pure functions (testable in Node); the Canvas
// 2D drawing routine consumes their output in the browser demo.

import { worldToScreen } from './camera.js';

// Chooses a "nice" tick interval (1/2/5 x 10^n millimetres) close to the
// requested target screen length.
export function chooseTickIntervalMm(pixelsPerMm, targetTickPx = 80) {
  const targetMm = targetTickPx / pixelsPerMm;
  const power = 10 ** Math.floor(Math.log10(targetMm));
  const candidates = [1, 2, 5, 10].map((m) => m * power);
  let best = candidates[0];
  for (const candidate of candidates) {
    if (Math.abs(candidate - targetMm) < Math.abs(best - targetMm)) best = candidate;
  }
  return best;
}

function formatMm(mm) {
  if (mm >= 100) return `${mm / 10} cm`;
  if (Number.isInteger(mm)) return `${mm} mm`;
  return `${Number(mm.toFixed(2))} mm`;
}

// Builds a ruler along the screen-right axis. Tick anchor points are placed
// in WORLD space at anchor + camera.right * offsetMm, then projected: since
// camera.right is a unit vector, adjacent ticks are exactly intervalMm apart
// physically and intervalMm * pixelsPerMm apart on screen, at any azimuth.
export function buildRuler(field, camera, viewport, { anchor = [0, 0, 0], targetTickPx = 80 } = {}) {
  const interval = chooseTickIntervalMm(camera.pixelsPerMm, targetTickPx);
  // Keep the ruler inside the plaque's inscribed footprint so ticks always
  // sit over measurable relief.
  const radius = Math.min(field.physicalWidthMm, field.physicalHeightMm) / 2;
  const tickCount = Math.floor(radius / interval);
  const ticks = [];
  for (let k = -tickCount; k <= tickCount; k += 1) {
    const worldPoint = [
      anchor[0] + camera.right[0] * interval * k,
      anchor[1] + camera.right[1] * interval * k,
      anchor[2] + camera.right[2] * interval * k,
    ];
    const screen = worldToScreen(camera, viewport, worldPoint);
    ticks.push({
      offsetMm: interval * k,
      x: screen.x,
      y: screen.y,
      label: formatMm(Math.abs(interval * k)),
    });
  }
  return {
    intervalMm: interval,
    pixelsPerMm: camera.pixelsPerMm,
    tickPx: interval * camera.pixelsPerMm,
    anchor: worldToScreen(camera, viewport, anchor),
    ticks,
  };
}

// Draws a ruler on a Canvas 2D context from a buildRuler() result. Purely
// presentational; the geometry comes from the pure builder above.
export function drawRuler(context, ruler, { insetPx = 14, color = '#e8eef4', shadow = 'rgba(0,0,0,0.65)' } = {}) {
  if (ruler.ticks.length < 2) return;
  const first = ruler.ticks[0];
  const last = ruler.ticks[ruler.ticks.length - 1];
  const baselineY = Math.min(first.y, last.y);
  const y = baselineY + insetPx * 2;
  context.save();
  context.strokeStyle = color;
  context.fillStyle = color;
  context.lineWidth = 1;
  context.font = '11px ui-monospace, SFMono-Regular, Menlo, monospace';
  context.textBaseline = 'top';
  context.shadowColor = shadow;
  context.shadowBlur = 3;
  context.beginPath();
  context.moveTo(first.x, y);
  context.lineTo(last.x, y);
  for (const tick of ruler.ticks) {
    context.moveTo(tick.x, y);
    context.lineTo(tick.x, y + 6);
  }
  context.stroke();
  context.shadowBlur = 3;
  context.fillText(`0`, first.x, y + 8);
  for (const tick of ruler.ticks.slice(1)) {
    const label = tick.label;
    const width = context.measureText(label).width;
    context.fillText(label, Math.min(tick.x - width / 2, last.x - width), y + 8);
  }
  context.shadowBlur = 0;
  context.fillText(
    `标尺间隔 ${ruler.intervalMm} mm = ${ruler.tickPx.toFixed(1)} px`,
    first.x,
    y + 24,
  );
  context.restore();
}
