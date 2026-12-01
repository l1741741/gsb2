// Turns wireframe segments into an SVG document.
//
// Two functions share one layout/formatting core:
//   * layoutWireframe(segments, options) -> laid-out segments in screen space
//     plus the view transform; the canvas preview draws exactly this list.
//   * toSVG(layout, options) -> string
//     serialises the same laid-out geometry. Because both paths consume the
//     same objects, the export cannot silently drift from the preview.
//
// Coordinates are rounded once, in the layout, and both writers use those
// rounded values. Anything non-finite is dropped rather than emitted as NaN.

import { MeshError } from './mesh.js';

export const DEFAULT_STYLE = Object.freeze({
  background: '#f7f5ef',
  visibleColor: '#1d2328',
  hiddenColor: '#98a2ab',
  triangulationColor: '#b7c0c7',
  widths: Object.freeze({
    silhouette: 2,
    crease: 1.35,
    triangulation: 0.7,
  }),
  hiddenWidths: Object.freeze({
    silhouette: 1.1,
    crease: 0.9,
    triangulation: 0.55,
  }),
  hiddenDash: '6 4',
  triangulationDash: '',
});

export function resolveStyle(style = {}) {
  return {
    ...DEFAULT_STYLE,
    ...style,
    widths: { ...DEFAULT_STYLE.widths, ...(style.widths ?? {}) },
    hiddenWidths: { ...DEFAULT_STYLE.hiddenWidths, ...(style.hiddenWidths ?? {}) },
  };
}

const KIND_PAINT_ORDER = Object.freeze({ triangulation: 0, crease: 1, silhouette: 2 });

// Painting order shared by the canvas preview and the SVG. Hidden edges are
// painted first so the solid visible lines always sit on top; within each
// visibility pass the thin triangulation seams go under the creases and the
// silhouette goes last. Sorting here (rather than at each writer) keeps the
// preview and the export literally identical.
export function paintOrder(segments) {
  return segments
    .map((segment, index) => ({ segment, index }))
    .sort((a, b) => {
      const hiddenDelta = Number(b.segment.hidden) - Number(a.segment.hidden);
      if (hiddenDelta !== 0) return hiddenDelta;
      const kindA = KIND_PAINT_ORDER[a.segment.kind] ?? 1;
      const kindB = KIND_PAINT_ORDER[b.segment.kind] ?? 1;
      if (kindA !== kindB) return kindA - kindB;
      return a.index - b.index;
    })
    .map(({ segment }) => segment);
}

// The single source of truth for how one segment is painted. The canvas and
// the SVG both call this.
export function segmentStyle(segment, style, { showHidden = true } = {}) {
  const resolved = resolveStyle(style);
  const kind = segment.kind === 'silhouette' || segment.kind === 'crease' || segment.kind === 'triangulation'
    ? segment.kind
    : 'crease';
  const hidden = Boolean(segment.hidden);
  if (hidden && !showHidden) return null;
  if (hidden) {
    return {
      stroke: resolved.hiddenColor,
      width: resolved.hiddenWidths[kind],
      dash: resolved.hiddenDash,
      opacity: 1,
    };
  }
  return {
    stroke: kind === 'triangulation' ? resolved.triangulationColor : resolved.visibleColor,
    width: resolved.widths[kind],
    dash: kind === 'triangulation' ? resolved.triangulationDash : '',
    opacity: 1,
  };
}

function round(value, digits) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function finitePoint(point) {
  return point && Number.isFinite(point.x) && Number.isFinite(point.y);
}

// Screen-space tolerance: pieces shorter than this are invisible at any zoom,
// and serialising them only fills the file with 0.003px slivers produced by
// grazing triangles. The view-space check catches true degeneracies early;
// the screen-space check runs after rounding so output never contains a
// "visible" line whose two ends round to the same pixel.
const SCREEN_EPSILON = 0.05;

function validSegment(segment, epsilon = 1e-9) {
  return segment && finitePoint(segment.start) && finitePoint(segment.end)
    && Math.hypot(segment.end.x - segment.start.x, segment.end.y - segment.start.y) > epsilon;
}

function dedupe(segments) {
  // Identical geometric lines can appear twice when a mesh has coincident
  // faces. Keep the first (paint order already puts the stronger style first).
  const seen = new Set();
  const out = [];
  for (const segment of segments) {
    const key = [segment.kind, segment.hidden,
      segment.start.x, segment.start.y, segment.end.x, segment.end.y,
      segment.end.x, segment.end.y, segment.start.x, segment.start.y].join(',');
    const reverse = [segment.kind, segment.hidden,
      segment.end.x, segment.end.y, segment.start.x, segment.start.y,
      segment.start.x, segment.start.y, segment.end.x, segment.end.y].join(',');
    if (seen.has(key) || seen.has(reverse)) continue;
    seen.add(key);
    out.push(segment);
  }
  return out;
}

// Re-filter a laid-out drawing without recomputing the transform. The view
// transform and bounds were derived from the full set, so removing lines (for
// example when the user hides occluded edges or a line class) never moves or
// rescales what remains. The result is still a layout, and the canvas and the
// SVG both consume it unchanged.
export function filterLayout(layout, predicate) {
  if (!layout) throw new MeshError('filterLayout needs a layout');
  return { ...layout, segments: layout.segments.filter(predicate) };
}

// Bounding box in view space. The box normally includes hidden geometry so
// toggling "show hidden lines" never rescales the drawing.
export function measureSegments(segments, { includeHidden = true } = {}) {
  const source = segments.filter((segment) => validSegment(segment));
  const filtered = includeHidden ? source : source.filter((segment) => !segment.hidden);
  const list = filtered.length > 0 ? filtered : source;
  if (list.length === 0) return null;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const segment of list) {
    for (const point of [segment.start, segment.end]) {
      if (point.x < minX) minX = point.x;
      if (point.y < minY) minY = point.y;
      if (point.x > maxX) maxX = point.x;
      if (point.y > maxY) maxY = point.y;
    }
  }
  if (!Number.isFinite(minX) || !Number.isFinite(maxX)) return null;
  return { minX, minY, maxX, maxY, width: maxX - minX, height: maxY - minY };
}

// View space has +y up; SVG and canvas have +y down. This is the only place the
// flip happens. The returned segments are the preview's draw list.
export function layoutWireframe(segments, {
  width = 640,
  height = 480,
  padding = 24,
  style,
  marginRatio = 0.06,
} = {}) {
  if (!(width > 0) || !(height > 0)) throw new MeshError('layout width and height must be positive');
  if (!(padding >= 0)) throw new MeshError('layout padding must be non-negative');
  const source = segments.filter((segment) => validSegment(segment));
  const bounds = measureSegments(source);
  const resolved = resolveStyle(style);
  if (!bounds) {
    return { width, height, bounds: null, scale: 1, offsetX: 0, offsetY: 0, segments: [], style: resolved, valid: 0, dropped: segments.length };
  }
  const availableWidth = Math.max(width - padding * 2, 1);
  const availableHeight = Math.max(height - padding * 2, 1);
  const contentWidth = Math.max(bounds.width, 1e-6);
  const contentHeight = Math.max(bounds.height, 1e-6);
  const margin = 1 + marginRatio;
  const scale = Math.min(availableWidth / (contentWidth * margin), availableHeight / (contentHeight * margin));
  const drawnWidth = contentWidth * scale;
  const drawnHeight = contentHeight * scale;
  const offsetX = padding + (availableWidth - drawnWidth) / 2 - bounds.minX * scale;
  const offsetY = padding + (availableHeight - drawnHeight) / 2 + bounds.maxY * scale;

  const toScreen = (point) => ({
    x: round(offsetX + point.x * scale, 3),
    y: round(offsetY - point.y * scale, 3),
  });

  const laidOut = source.map((segment) => ({
    ...segment,
    start: toScreen(segment.start),
    end: toScreen(segment.end),
  })).filter((segment) => validSegment(segment, SCREEN_EPSILON));

  return {
    width,
    height,
    bounds,
    scale,
    offsetX,
    offsetY,
    // Paint order is baked into the layout so the canvas and the SVG consume
    // the same sequence, not merely the same set of lines.
    segments: dedupe(paintOrder(laidOut)),
    style: resolved,
    valid: laidOut.length,
    dropped: segments.length - laidOut.length,
  };
}

function escapeXml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function formatNumber(value, digits = 3) {
  if (!Number.isFinite(value)) throw new MeshError('attempted to serialise a non-finite coordinate');
  const rounded = round(value, digits);
  return Object.is(rounded, -0) ? '0' : String(rounded);
}

// Serialise a layout produced by layoutWireframe (preferred) or raw view-space
// segments (laid out here with the same function).
export function toSVG(segmentsOrLayout, {
  width = 640,
  height = 480,
  padding = 24,
  showHidden = true,
  style,
  title = 'Hidden-line wireframe',
} = {}) {
  const layout = Array.isArray(segmentsOrLayout)
    ? layoutWireframe(segmentsOrLayout, { width, height, padding, style })
    : segmentsOrLayout;
  if (!layout || !Array.isArray(layout.segments)) throw new MeshError('toSVG needs segments or a layout');
  const resolved = resolveStyle(style ?? layout.style);

  const body = [];
  // The layout is already in paint order; iterate it as-is so the serialised
  // sequence is literally the preview's draw sequence.
  for (const segment of layout.segments) {
    const paint = segmentStyle(segment, resolved, { showHidden });
    if (!paint) continue;
    const classification = segment.hidden ? 'hidden' : 'visible';
    const dash = paint.dash ? ` stroke-dasharray="${escapeXml(paint.dash)}"` : '';
    body.push(
      `    <line class="${classification}" data-kind="${escapeXml(segment.kind)}"`
      + ` x1="${formatNumber(segment.start.x)}" y1="${formatNumber(segment.start.y)}"`
      + ` x2="${formatNumber(segment.end.x)}" y2="${formatNumber(segment.end.y)}"`
      + ` stroke="${escapeXml(paint.stroke)}" stroke-width="${formatNumber(paint.width, 3)}"`
      + ` stroke-linecap="round"${dash} />`,
    );
  }

  const visibleCount = layout.segments.filter((segment) => !segment.hidden).length;
  const hiddenCount = layout.segments.length - visibleCount;
  const descriptions = [
    `${visibleCount} visible, ${hiddenCount} hidden, hidden ${showHidden ? 'shown' : 'omitted'}`,
  ];
  if (layout.bounds) {
    descriptions.push(
      `view bounds ${formatNumber(layout.bounds.minX, 4)} ${formatNumber(layout.bounds.minY, 4)}`
      + ` ${formatNumber(layout.bounds.maxX, 4)} ${formatNumber(layout.bounds.maxY, 4)}`,
    );
  }
  // `descriptions[1]` only exists when there is a bounding box to report.

  return `<?xml version="1.0" encoding="UTF-8"?>\n`
    + `<svg xmlns="http://www.w3.org/2000/svg" width="${formatNumber(layout.width / 1, 0)}" height="${formatNumber(layout.height / 1, 0)}"`
    + ` viewBox="0 0 ${formatNumber(layout.width / 1, 0)} ${formatNumber(layout.height / 1, 0)}" fill="none">\n`
    + `  <title>${escapeXml(title)}</title>\n`
    + `  <style>\n`
    + `    line { stroke-linecap: round; }\n`
    + `  </style>\n`
    + `  <rect x="0" y="0" width="100%" height="100%" fill="${escapeXml(resolved.background)}" />\n`
    + `  <desc>${escapeXml(descriptions[0])}</desc>\n`
    + (descriptions[1] ? `  <desc>${escapeXml(descriptions[1])}</desc>\n` : '')
    + body.join('\n') + (body.length ? '\n' : '')
    + `</svg>\n`;
}

export function renderWireframeSVG(segments, options = {}) {
  if (!Array.isArray(segments)) throw new MeshError('renderWireframeSVG needs an array of segments');
  return toSVG(segments, options);
}

// Tiny reader for tests and for the "compare with preview" self-check.
export function parseSVGLines(svg) {
  const lines = [];
  const pattern = /<line class="([^"]+)" data-kind="([^"]*)" x1="([^"]+)" y1="([^"]+)" x2="([^"]+)" y2="([^"]+)"[^>]*stroke="([^"]+)" stroke-width="([^"]+)"/g;
  for (const match of svg.matchAll(pattern)) {
    lines.push({
      hidden: match[1] === 'hidden',
      kind: match[2],
      x1: Number(match[3]),
      y1: Number(match[4]),
      x2: Number(match[5]),
      y2: Number(match[6]),
      stroke: match[7],
      width: Number(match[8]),
    });
  }
  return lines;
}
