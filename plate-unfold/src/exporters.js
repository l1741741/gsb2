// Exporters: manufacturing SVG per plate and a dimension table in CSV.
//
// Both read from the same `analysis` result, so plate numbers, units and the
// projected direction can never diverge between the drawing and the table. The
// SVG carries the direction and units in metadata as well as in the file name.

const SVG_NS = 'http://www.w3.org/2000/svg';

export function svgFileName(plate) {
  return `${plate.id}.svg`;
}

/**
 * Draw exactly the machining contour: one path per plate, outer ring plus hole
 * rings in a single `fill-rule="evenodd"` path. Internal triangulation edges
 * never appear because `plate.contour` is produced by boundary cancellation.
 */
export function plateToSvg(plate, { padding = 5, strokeWidth = 0.25 } = {}) {
  if (!plate || !Array.isArray(plate.contour?.outer) || plate.contour.outer.length < 3) {
    throw new TypeError('plate.contour.outer must contain at least three points');
  }
  const width = round(plate.width + padding * 2, 4);
  const height = round(plate.height + padding * 2, 4);
  const toPath = ([x, y]) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new TypeError('contour points must be finite numbers');
    return `${round(x + padding, 4)} ${round(y + padding, 4)}`;
  };
  const ring = (points) => `M ${points.map(toPath).join(' L ')} Z`;
  const pathData = [ring(plate.contour.outer), ...plate.contour.holes.map(ring)].join(' ');

  // The unit label is the model's own unit, so the SVG physical size and the
  // dimension table cannot disagree. Only valid CSS absolute units can go on
  // width/height; other labels fall back to the viewBox with the label in data.
  const direction = faceDirectionLabel(plate);
  const absoluteUnits = new Set(['mm', 'cm', 'in', 'pt', 'pc', 'px']);
  const sizeSuffix = absoluteUnits.has(plate.units) ? plate.units : '';
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="${SVG_NS}" width="${width}${sizeSuffix}" height="${height}${sizeSuffix}" viewBox="0 0 ${width} ${height}" data-plate="${escapeXml(plate.id)}" data-units="${escapeXml(plate.units)}" data-direction="${escapeXml(direction)}">
  <title>${escapeXml(plate.id)} — ${escapeXml(plate.units)}</title>
  <desc>Plate ${escapeXml(plate.id)} from faces ${escapeXml(plate.rawFaceNumbers.join(', '))}; units ${escapeXml(plate.units)}; up direction ${escapeXml(direction)}.</desc>
  <g fill="#ffffff" fill-rule="evenodd" stroke="#000000" stroke-width="${strokeWidth}" stroke-linejoin="round">
    <path d="${pathData}"/>
  </g>
</svg>
`;
}

/**
 * Human-readable direction label used identically by SVG and CSV, so a user can
 * match a drawing to a row. Plate-local axes are meaningful only against the
 * reference up, so we state both the world vector and the fallback flag.
 */
export function faceDirectionLabel(plate) {
  const up = formatVec(plate.frame.upAxis);
  return plate.frame.fallbackUsed
    ? `up=${up} (fallback, reference parallel to normal)`
    : `up=${up}`;
}

/** Dimension table rows. One row per plate; same IDs as the SVG file names. */
export function dimensionRows(analysis) {
  return analysis.plates.map((plate) => ({
    plate: plate.id,
    units: plate.units,
    direction: faceDirectionLabel(plate),
    direction_fallback: plate.frame.fallbackUsed ? 'yes' : 'no',
    width: round(plate.width, 3),
    height: round(plate.height, 3),
    area: round(plate.area, 3),
    holes: plate.contour.holes.length,
    hole_centroids: plate.holeCentroids.map(({ xy }) => `${round(xy[0], 3)};${round(xy[1], 3)}`).join(' | '),
    source_faces: plate.rawFaceNumbers.join(' '),
    triangles: plate.triangleCount,
  }));
}

const DIMENSION_HEADERS = [
  'plate',
  'units',
  'direction',
  'direction_fallback',
  'width',
  'height',
  'area',
  'holes',
  'hole_centroids',
  'source_faces',
  'triangles',
];

export function dimensionTableCsv(analysis) {
  const rows = dimensionRows(analysis);
  const quote = (value) => {
    const text = String(value);
    return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  };
  return [
    DIMENSION_HEADERS.join(','),
    ...rows.map((row) => DIMENSION_HEADERS.map((key) => quote(row[key])).join(',')),
  ].join('\n') + '\n';
}

/**
 * Machine-readable report: raw face numbers, treatment and resolutions for
 * every issue, plus the per-plate direction used in the exports.
 */
export function reportJson(analysis) {
  return {
    tool: 'plate-unfold',
    version: 1,
    model: analysis.report.name,
    units: analysis.report.units,
    tolerance: analysis.report.tolerance,
    angleToleranceDeg: analysis.report.angleToleranceDeg,
    referenceUp: analysis.report.referenceUp,
    stats: analysis.report.inputStats,
    plates: analysis.report.plates.map((plate) => ({
      plate: plate.id,
      units: plate.units,
      direction: faceDirectionLabel(plate),
      directionFallback: plate.frame.fallbackUsed,
      width: round(plate.width, 3),
      height: round(plate.height, 3),
      area: round(plate.area, 3),
      outerArea: round(plate.outerArea, 3),
      holeAreas: plate.holeAreas.map((value) => round(value, 3)),
      holes: plate.contour.holes.length,
      holeCentroids: plate.holeCentroids.map(({ xy, xyz }) => ({
        xy: xy.map((value) => round(value, 3)),
        xyz: xyz.map((value) => round(value, 3)),
      })),
      sourceFaces: plate.rawFaceNumbers,
      triangles: plate.triangleCount,
    })),
    issues: analysis.report.issues.map((issue) => ({
      type: issue.type,
      faces: issue.faces ?? [],
      detail: issue.detail,
      resolution: issue.resolution,
      ...(issue.plates ? { plates: issue.plates } : {}),
      ...(issue.edges ? { edges: issue.edges } : {}),
    })),
    skippedFaces: analysis.report.skippedFaces,
  };
}

function formatVec(vec) {
  return `(${vec.map((value) => round(value, 4)).join(', ')})`;
}

function escapeXml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function round(value, digits) {
  const factor = 10 ** digits;
  const result = Math.round(value * factor) / factor;
  return Object.is(result, -0) ? 0 : result;
}
