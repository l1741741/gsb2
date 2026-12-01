// Preview and diff image writers.
//
// Everything is rendered on a light/dark checkerboard so semi-transparent
// strokes and shadow ramps are visible, and every panel carries its own pixel
// size and origin. The diff panel uses a fixed severity ramp: blue = coverage
// lost, orange = coverage gained, magenta = line-preserving pass acted here.

import { drawText, measureText, GLYPH_HEIGHT } from './font.js';
import { fillRect, magnify, overlayRect, createSurface, compositOver, blendPixel } from './raster.js';

const PANEL_BACKGROUND = [24, 30, 38, 255];
const TEXT = [226, 233, 240, 255];
const MUTED = [140, 156, 172, 255];
const BORDER = [70, 86, 102, 255];

const CHECKER_LIGHT = [216, 221, 226];
const CHECKER_DARK = [176, 183, 191];

function checkerboard(width, height, cell = 8) {
  const surface = createSurface(width, height, [220, 225, 230, 255]);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const parity = (Math.floor(x / cell) + Math.floor(y / cell)) % 2;
      const colour = parity === 0 ? CHECKER_LIGHT : CHECKER_DARK;
      const offset = (y * width + x) * 4;
      surface.data[offset] = colour[0];
      surface.data[offset + 1] = colour[1];
      surface.data[offset + 2] = colour[2];
      surface.data[offset + 3] = 255;
    }
  }
  return surface;
}

function checkerPanel(image, zoom) {
  const scaled = magnify(image, zoom);
  const surface = checkerboard(scaled.width, scaled.height);
  compositOver(surface, scaled, 0, 0);
  return surface;
}

function captionSurface(width, lines, height) {
  const surface = createSurface(width, height, PANEL_BACKGROUND);
  fillRect(surface, 0, 0, width, 1, BORDER);
  let y = 6;
  for (const [text, colour, scale] of lines) {
    if (text === '') {
      y += 4;
      continue;
    }
    drawText(surface, text, 6, y, colour, scale);
    y += GLYPH_HEIGHT * scale + 3;
  }
  return surface;
}

function panel(image, zoom, lines) {
  const canvas = checkerPanel(image, zoom);
  const lineHeight = lines.filter(([text]) => text !== '').length * 10 + lines.filter(([text]) => text === '').length * 4 + 8;
  const caption = captionSurface(canvas.width, lines, lineHeight);
  return { canvas, caption };
}

function composePanels(panels, title, note) {
  const gap = 12;
  const margin = 12;
  const titleHeight = 22;
  const noteHeight = note ? 16 : 0;
  const panelWidth = panels.reduce((sum, entry) => sum + entry.canvas.width, 0)
    + gap * (panels.length - 1) + margin * 2;
  // The note and title must fit even when the panels are narrow, so the canvas
  // is widened to the longest line instead of clipping the text.
  const titleWidth = measureText(title, 2) + margin * 2;
  const noteWidth = note ? measureText(note, 1) + margin * 2 : 0;
  const width = Math.max(panelWidth, titleWidth, noteWidth);
  const contentHeight = Math.max(...panels.map((entry) => entry.canvas.height + entry.caption.height));
  const height = margin + titleHeight + contentHeight + noteHeight + margin;
  const surface = createSurface(width, height, PANEL_BACKGROUND);
  drawText(surface, title, margin, margin, TEXT, 2);
  if (note) drawText(surface, note, margin, height - margin - noteHeight + 4, MUTED, 1);
  let x = margin;
  const top = margin + titleHeight;
  for (const entry of panels) {
    fillRect(surface, x, top, entry.canvas.width, entry.canvas.height, [0, 0, 0, 0]);
    compositOver(surface, entry.canvas, x, top);
    overlayRect(surface, x, top, entry.canvas.width, entry.canvas.height, BORDER, 1);
    compositOver(surface, entry.caption, x, top + entry.canvas.height);
    x += entry.canvas.width + gap;
  }
  return surface;
}

// Draws region outlines on a surface that displays `image` at `zoom`. Regions
// are in source-pixel coordinates; `crop` maps them into the displayed image.
// Protect is green, ignore is amber, matching the report's terminology.
export function drawRegionOverlay(surface, regions, crop, zoom) {
  for (const region of regions) {
    const colour = region.type === 'protect' ? [64, 214, 130] : [230, 168, 64];
    const toX = (x) => (x - crop.x) * zoom;
    const toY = (y) => (y - crop.y) * zoom;
    if (region.shape === 'rect') {
      overlayRect(surface, toX(region.x), toY(region.y),
        region.width * zoom, region.height * zoom, colour, 0.9);
    } else if (region.shape === 'ellipse') {
      const cx = toX(region.cx);
      const cy = toY(region.cy);
      const rx = region.rx * zoom;
      const ry = region.ry * zoom;
      for (let angle = 0; angle < Math.PI * 2; angle += 0.02) {
        blendPixel(surface, Math.round(cx + Math.cos(angle) * rx), Math.round(cy + Math.sin(angle) * ry), colour, 0.9);
      }
    } else {
      for (let i = 0; i < region.points.length; i += 1) {
        const [ax, ay] = region.points[i];
        const [bx, by] = region.points[(i + 1) % region.points.length];
        drawLine(surface, toX(ax), toY(ay), toX(bx), toY(by), colour, 0.9);
      }
    }
  }
}

function drawLine(surface, x0, y0, x1, y1, colour, alpha) {
  const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0));
  if (steps === 0) {
    blendPixel(surface, Math.round(x0), Math.round(y0), colour, alpha);
    return;
  }
  for (let step = 0; step <= steps; step += 1) {
    const t = step / steps;
    blendPixel(surface, Math.round(x0 + (x1 - x0) * t), Math.round(y0 + (y1 - y0) * t), colour, alpha);
  }
}


export function writePreview({ source, output, plain, crop, scaling, breaks, zoom, regions = [] }) {
  // Display every panel at the same physical scale: the source uses a zoom
  // reduced by the shrink ratio, so panel widths line up and a 1-source-pixel
  // line looks the same size as the output that replaced it.
  const sourceZoom = Math.max(1, Math.round(zoom * Math.min(scaling.scaleX, scaling.scaleY)));
  const regionHint = regions.length
    ? `${regions.filter((r) => r.type === 'protect').length} PROTECT / ${regions.filter((r) => r.type === 'ignore').length} IGNORE`
    : 'NO REGIONS';
  const sourcePanel = panel(source, sourceZoom, [
    ['SOURCE', TEXT, 1],
    [`${source.width} X ${source.height} PX`, MUTED, 1],
    [`CROP X${crop.x} Y${crop.y}`, MUTED, 1],
    [regionHint, MUTED, 1],
  ]);
  if (regions.length) drawRegionOverlay(sourcePanel.canvas, regions, crop, sourceZoom);
  const plainPanel = panel(plain, zoom, [
    ['PLAIN SHRINK', TEXT, 1],
    [`${plain.width} X ${plain.height} PX`, MUTED, 1],
    [`SAMPLE ${scaling.scaleX.toFixed(4)} X ${scaling.scaleY.toFixed(4)}`, MUTED, 1],
    [`DISPLAY ZOOM ${zoom}X`, MUTED, 1],
  ]);
  // Regions on the output panel are mapped through the same source-pixel
  // coordinates, so the outline lands where the crop/footprint mapping says.
  if (regions.length) drawRegionOverlay(plainPanel.canvas, regions, crop, zoom);
  const protectedPanel = panel(output, zoom, [
    ['LINE PRESERVING', TEXT, 1],
    [`${output.width} X ${output.height} PX`, MUTED, 1],
    [`BREAKS ${breaks.length}`, breaks.length ? [255, 160, 120] : MUTED, 1],
    [`DISPLAY ZOOM ${zoom}X`, MUTED, 1],
  ]);
  return composePanels(
    [sourcePanel, plainPanel, protectedPanel],
    'LINE ART SHRINK PREVIEW',
    'PANELS SHARE ONE DISPLAY SCALE. GREEN = PROTECT, AMBER = IGNORE (SOURCE PIXELS). OUTPUT PNG FILES ARE NEVER ZOOMED.',
  );
}

// Diff image only: orange where the line pass restored coverage, blue where it
// (never, by construction) removed some. Everything unchanged is transparent so
// a checkerboard shows through.
export function writeDiff({ plain, output, target, zoom }) {
  const width = target.width;
  const height = target.height;
  const plainData = plain.data ?? plain;
  const outputData = output.data ?? output;
  const diffData = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    const plainAlpha = plainData[i * 4 + 3] / 255;
    const outputAlpha = outputData[i * 4 + 3] / 255;
    const delta = outputAlpha - plainAlpha;
    const offset = i * 4;
    if (Math.abs(delta) < 1 / 255) continue;
    if (delta > 0) {
      // Orange hue held constant; strength only changes opacity, so a small
      // change reads as a faint orange rather than a different hue.
      const strength = Math.min(1, delta * 4);
      diffData[offset] = 255;
      diffData[offset + 1] = Math.round(120 + 40 * strength);
      diffData[offset + 2] = 30;
      diffData[offset + 3] = Math.round(70 + 160 * strength);
    } else {
      // Blue is reserved for lost coverage. The line pass never produces it,
      // so this branch should only appear if the widening invariant breaks.
      const strength = Math.min(1, -delta * 4);
      diffData[offset] = 30;
      diffData[offset + 1] = Math.round(120 + 40 * strength);
      diffData[offset + 2] = 255;
      diffData[offset + 3] = Math.round(70 + 160 * strength);
    }
  }
  const diff = { width, height, data: diffData };
  return composePanels([panel(diff, zoom, [
    ['ALPHA DIFF PLAIN VS LINE', TEXT, 1],
    [`${width} X ${height} PX`, MUTED, 1],
    ['ORANGE = ADDED COVERAGE', MUTED, 1],
    ['BLUE = LOST COVERAGE', MUTED, 1],
  ])], 'DIFF PLAIN VS LINE PRESERVING', 'DIFF IS IN OUTPUT PIXELS. TRANSPARENT = IDENTICAL IN BOTH VERSIONS.');
}

// Break overlay: the line-preserving result with a red box around every split
// fragment still present, plus an amber box around each fragment that the plain
// shrink had split but the line pass repaired. Strokes already separate in the
// source are never boxed, because detection is keyed on source components.
export function writeBreakOverlay({ output, breaks, repairedBreaks = [], crop, target, zoom }) {
  const width = target.width;
  const height = target.height;
  const outputData = output.data ?? output;
  const breakSurface = checkerPanel({ width, height, data: outputData }, zoom);
  for (const entry of repairedBreaks) {
    for (const fragment of entry.outputFragments) {
      overlayRect(breakSurface,
        fragment.bounds.x * zoom,
        fragment.bounds.y * zoom,
        fragment.bounds.width * zoom,
        fragment.bounds.height * zoom,
        [230, 168, 64], 0.9);
    }
  }
  for (const entry of breaks) {
    for (const fragment of entry.fragments) {
      overlayRect(breakSurface,
        fragment.outputBounds.x * zoom,
        fragment.outputBounds.y * zoom,
        fragment.outputBounds.width * zoom,
        fragment.outputBounds.height * zoom,
        [255, 96, 96], 0.95);
    }
  }
  // Crop outlines show which part of each output corresponds to the source
  // crop, so the reader can check alignment without guessing.
  overlayRect(breakSurface, 0, 0, breakSurface.width, breakSurface.height, [96, 200, 255], 0.7);
  const breakPanel = {
    canvas: breakSurface,
    caption: captionSurface(breakSurface.width, [
      ['BREAK OVERLAY', TEXT, 1],
      [`${width} X ${height} PX`, MUTED, 1],
      [`CROP X${crop.x} Y${crop.y} ${target.width} X ${target.height}`, MUTED, 1],
      [`${breaks.length} REMAINING / ${repairedBreaks.length} PLAIN-ONLY`, MUTED, 1],
    ], 8 + 4 * 10),
  };
  return composePanels(
    [breakPanel],
    'BREAK OVERLAY',
    'RED = STILL SPLIT IN THE LINE RESULT. AMBER = SPLIT BY PLAIN SHRINK, REPAIRED BY THE LINE PASS. ALREADY-BROKEN STROKES ARE NOT BOXED.',
  );
}


