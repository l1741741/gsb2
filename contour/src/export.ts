/**
 * Exports: SVG drawing, per-line coordinate lists (JSON + CSV), and a complete
 * analysis document. Every coordinate is a ground coordinate from the one shared
 * frame (see grid.ts). Number formatting is fixed-precision and trims trailing
 * zeros, so re-running the same input produces byte-identical output.
 */

import { type ElevationGrid, type GridSpec, coordinateSystem, formatNumber, gridBounds } from './grid.ts';
import { type ContourLine, type ContourResult, type LineStatus } from './contour.ts';
import { edgeKeyLabel } from './keys.ts';

export const LEVEL_COLORS = ['#e07a5f', '#3d8b74', '#c9a227', '#5b7fb5', '#a05f9c', '#4f9a3c', '#b65f7a', '#2f8f9d'];

/** Stable colour for a level regardless of how many levels are shown. */
export function levelColor(level: number, levels: number[]): string {
  const index = levels.indexOf(level);
  return LEVEL_COLORS[(index >= 0 ? index : 0) % LEVEL_COLORS.length];
}

export function levelLabel(level: number): string {
  return formatNumber(level, 3);
}

const REASON_TEXT: Record<string, string> = {
  'grid-edge': '图边',
  'missing-data': '缺数据',
};

export function statusText(status: LineStatus, spec: GridSpec): string {
  switch (status.kind) {
    case 'closed':
      return '闭环';
    case 'point':
      return `孤立点（${status.note}）`;
    case 'open': {
      if (status.reason === 'grid-edge') {
        const side: Record<string, string> = { north: '北', east: '东', south: '南', west: '西' };
        return `开口·${REASON_TEXT['grid-edge']}（${side[status.side]}缘）`;
      }
      const g = groundOfCell(spec, status.cell.column, status.cell.row);
      return `开口·${REASON_TEXT['missing-data']}（格 ${status.cell.column},${status.cell.row} 中心 ${
        formatNumber(g.x, 2)},${formatNumber(g.y, 2)}）`;
    }
  }
}

function groundOfCell(spec: GridSpec, column: number, row: number) {
  return {
    x: spec.originX + (column + 0.5) * spec.spacingX,
    y: spec.originY + (row + 0.5) * spec.spacingY,
  };
}

export interface SvgOptions {
  /** Include the height raster as a faint backdrop of cell values. */
  showHeights?: boolean;
  /** Include the grid lattice. */
  showGrid?: boolean;
  /** Include crossing dots and end markers with reasons. */
  showMarkers?: boolean;
  /** Ground margin around the raster. */
  margin?: number;
  /** Pixels per ground metre; 0 or omitted means "fit". */
  scale?: number;
}

interface Transform {
  x: (groundX: number) => number;
  y: (groundY: number) => number;
  toPixels: number;
}

function makeTransform(spec: GridSpec, options: SvgOptions): { transform: Transform; width: number; height: number; viewBox: string } {
  const bounds = gridBounds(spec);
  const step = Math.min(spec.spacingX, spec.spacingY);
  // Margin is a number of metres; the default leaves room for end labels.
  const margin = options.margin ?? step * 0.55;
  const groundWidth = bounds.maxX - bounds.minX + margin * 2;
  const groundHeight = bounds.maxY - bounds.minY + margin * 2;
  const scale = options.scale && options.scale > 0 ? options.scale : 0;
  const width = scale > 0 ? groundWidth * scale : groundWidth * 90;
  const height = scale > 0 ? groundHeight * scale : groundHeight * 90;
  const toPixels = width / groundWidth;
  const transform: Transform = {
    x: (gx: number) => (gx - (bounds.minX - margin)) * toPixels,
    y: (gy: number) => (gy - (bounds.minY - margin)) * toPixels,
    toPixels,
  };
  return { transform, width: round(width), height: round(height), viewBox: `0 0 ${round(width)} ${round(height)}` };
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function num(value: number, digits = 6): string {
  const formatted = formatNumber(value, digits);
  return formatted === '-0' ? '0' : formatted;
}

/**
 * Render one SVG. Closed rings are paths with no fill; open lines are polylines and
 * carry a diamond marker plus a reason label at each end. The SVG uses the same
 * y-down convention as the ground frame, so no flip is applied.
 */
export function renderSVG(result: ContourResult, options: SvgOptions = {}): string {
  const { spec } = result.grid;
  const { transform, width, height, viewBox } = makeTransform(spec, options);
  const showGrid = options.showGrid ?? true;
  const showHeights = options.showHeights ?? false;
  const showMarkers = options.showMarkers ?? true;
  const parts: string[] = [];
  parts.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${num(width)}" height="${num(height)}" viewBox="${viewBox}" role="img" aria-label="contour map">`);

  parts.push(`<rect x="0" y="0" width="${num(width)}" height="${num(height)}" fill="#f7f4ec"/>`);

  if (showHeights) {
    for (let row = 0; row < spec.rows; row += 1) {
      for (let column = 0; column < spec.columns; column += 1) {
        const value = result.grid.nodes[row * spec.columns + column];
        const ground = { x: spec.originX + column * spec.spacingX, y: spec.originY + row * spec.spacingY };
        parts.push(`<text x="${num(transform.x(ground.x), 2)}" y="${num(transform.y(ground.y), 2)}" font-size="${num(transform.toPixels * 0.028)}" fill="#9a917f" text-anchor="middle" dominant-baseline="central">${value === null ? '·' : formatNumber(value, 2)}</text>`);
      }
    }
  }

  if (showGrid) {
    parts.push('<g stroke="#b8b09c" stroke-width="1">');
    const bounds = gridBounds(spec);
    for (let column = 0; column < spec.columns; column += 1) {
      const x = spec.originX + column * spec.spacingX;
      parts.push(`<line x1="${num(transform.x(x), 2)}" y1="${num(transform.y(bounds.minY), 2)}" x2="${num(transform.x(x), 2)}" y2="${num(transform.y(bounds.maxY), 2)}"/>`);
    }
    for (let row = 0; row < spec.rows; row += 1) {
      const y = spec.originY + row * spec.spacingY;
      parts.push(`<line x1="${num(transform.x(bounds.minX), 2)}" y1="${num(transform.y(y), 2)}" x2="${num(transform.x(bounds.maxX), 2)}" y2="${num(transform.y(y), 2)}"/>`);
    }
    parts.push('</g>');
  }

  // Missing nodes as hatched squares, so holes are visible in the export.
  const missingNodes: Array<{ x: number; y: number }> = [];
  for (let row = 0; row < spec.rows; row += 1) {
    for (let column = 0; column < spec.columns; column += 1) {
      const value = result.grid.nodes[row * spec.columns + column];
      if (value === null) missingNodes.push({ x: spec.originX + column * spec.spacingX, y: spec.originY + row * spec.spacingY });
    }
  }
  if (missingNodes.length > 0) {
    const half = Math.min(spec.spacingX, spec.spacingY) * 0.32;
    parts.push('<g fill="#6b6252" fill-opacity="0.35">');
    for (const node of missingNodes) {
      parts.push(`<rect x="${num(transform.x(node.x - half), 2)}" y="${num(transform.y(node.y - half), 2)}" width="${num(transform.toPixels * half * 2, 2)}" height="${num(transform.toPixels * half * 2, 2)}"/>`);
    }
    parts.push('</g>');
  }

  parts.push('<g fill="none" stroke-linejoin="round" stroke-linecap="round">');
  for (const line of result.lines) {
    const color = levelColor(line.level, result.levels);
    const points = line.vertices
      .map((point) => `${num(transform.x(point.x), 2)},${num(transform.y(point.y), 2)}`)
      .join(' ');
    const width = line.closed ? 2.2 : 1.6;
    parts.push(`<g data-line-id="${line.id}" data-level="${num(line.level, 6)}" data-status="${line.status.kind}">`);
    if (line.closed) {
      parts.push(`<path d="M ${points.split(' ').join(' L ')} Z" pathLength="${num(line.length, 3)}" stroke="${color}" stroke-width="${width}"/>`);
    } else if (line.status.kind === 'point') {
      // A point contour: a tiny hollow dot, deliberately not a ring.
      const [first] = line.vertices;
      parts.push(`<circle cx="${num(transform.x(first.x), 2)}" cy="${num(transform.y(first.y), 2)}" r="${num(transform.toPixels * 0.06, 2)}" stroke="${color}" stroke-width="1.2" stroke-dasharray="2 2"/>`);
    } else {
      parts.push(`<polyline points="${points}" stroke="${color}" stroke-width="${width}" stroke-dasharray="8 3 2 3"/>`);
      if (showMarkers) {
        const first = line.vertices[0];
        const last = line.vertices[line.vertices.length - 1];
        for (const [endpoint, index] of [[first, 0], [last, 1]] as const) {
          const px = transform.x(endpoint.x);
          const py = transform.y(endpoint.y);
          parts.push(`<rect x="${num(px - 3, 2)}" y="${num(py - 3, 2)}" width="6" height="6" fill="${color}" stroke="#2a2a26" stroke-width="0.8" transform="rotate(45 ${num(px, 2)} ${num(py, 2)})"/>`);
          const text = index === 0 ? statusText(line.status, spec) : '开口端';
          const anchor = px < width / 2 ? 'start' : 'end';
          const dx = px < width / 2 ? 7 : -7;
          const fontSize = Math.max(5.5, Math.min(11, transform.toPixels * specSpacingFactor(spec)));
          parts.push(`<text x="${num(px + dx, 2)}" y="${num(py - 6, 2)}" font-size="${num(fontSize, 2)}" fill="#2a2a26" text-anchor="${anchor}" paint-order="stroke" stroke="#f7f4ec" stroke-width="${num(fontSize / 6, 2)}">${escapeXml(text)}</text>`);
        }
      }
    }
    parts.push('</g>');
  }
  parts.push('</g>');

  // Level legend in the top-left corner of the drawing.
  parts.push('<g font-size="12" fill="#2a2a26">');
  let legendY = 16;
  for (const level of result.levels) {
    parts.push(`<rect x="10" y="${legendY - 9}" width="18" height="3" fill="${levelColor(level, result.levels)}"/>`);
    parts.push(`<text x="34" y="${legendY}">等值 ${escapeXml(levelLabel(level))}</text>`);
    legendY += 18;
  }
  parts.push('</g>');

  parts.push(`<!-- coordinate system: ground; x=east; y=south; columns=${spec.columns}; rows=${spec.rows}; spacingX=${num(spec.spacingX)}; spacingY=${num(spec.spacingY)}; originX=${num(spec.originX)}; originY=${num(spec.originY)} -->`);
  parts.push('</svg>');
  return parts.join('\n');
}

function specSpacingFactor(spec: GridSpec): number {
  return Math.min(spec.spacingX, spec.spacingY) * 0.045;
}

function escapeXml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// ---------------------------------------------------------------------------
// Per-line coordinate list
// ---------------------------------------------------------------------------

export interface LineRecord {
  id: number;
  level: number;
  closed: boolean;
  status: LineStatus;
  statusText: string;
  start: { x: number; y: number } | null;
  end: { x: number; y: number } | null;
  bounds: { minX: number; minY: number; maxX: number; maxY: number };
  length: number;
  vertexCount: number;
  /** Crossing edge key per vertex, e.g. H3:1 or V2:3. */
  edgeKeys: string[];
  vertices: Array<{ x: number; y: number }>;
}

export function lineRecords(result: ContourResult): LineRecord[] {
  const { spec } = result.grid;
  return result.lines.map((line: ContourLine) => {
    const first = line.vertices[0] ?? null;
    const last = line.vertices[line.vertices.length - 1] ?? null;
    return {
      id: line.id,
      level: line.level,
      closed: line.closed,
      status: line.status,
      statusText: statusText(line.status, spec),
      start: first,
      end: line.closed ? first : last,
      bounds: line.bounds,
      length: round6(line.length),
      vertexCount: line.vertices.length,
      edgeKeys: line.vertexKeys.map(edgeKeyLabel),
      vertices: line.vertices.map((point) => ({ x: round6(point.x), y: round6(point.y) })),
    };
  });
}

function round6(value: number): number {
  const rounded = Math.round(value * 1e6) / 1e6;
  return Object.is(rounded, -0) ? 0 : rounded;
}

/**
 * Machine-readable analysis document. Includes the echoed input, the coordinate
 * system, per-line records, per-level summaries and the warnings.
 */
export function buildExportDocument(result: ContourResult): Record<string, unknown> {
  const { spec, ...gridRest } = result.grid;
  return {
    format: 'gsb2-contour-analysis',
    version: 1,
    coordinateSystem: coordinateSystem(spec),
    grid: {
      spec,
      missingMarker: result.grid.missingMarker ?? 'null',
      name: gridRest.name,
      missingNodes: missingNodes(result.grid),
      values: result.grid.nodes,
    },
    levels: result.levels,
    warnings: result.warnings,
    summary: result.summary,
    lines: lineRecords(result).map((record) => ({
      ...record,
      statusText: statusText(record.status, spec),
    })),
    levelSummaries: result.details.map((detail) => ({
      level: detail.level,
      crossings: detail.crossingCount,
      segments: detail.graph.segments.map((segment) => ({
        a: edgeKeyLabel(segment.a),
        b: edgeKeyLabel(segment.b),
        column: segment.column,
        row: segment.row,
      })),
      cells: detail.cells.map((cell) => ({
        column: cell.column,
        row: cell.row,
        mask: cell.mask,
        missing: cell.missing,
        corners: cell.corners,
        centre: cell.centre,
        saddle: cell.saddle,
        flatEdges: cell.flatEdges,
        cuts: cell.cuts.map((cut) => ({ edge: cut.edge, key: edgeKeyLabel(cut.key), x: round6(cut.point.x), y: round6(cut.point.y) })),
        segments: cell.segments,
        explanation: cell.explanation,
      })),
    })),
    linesByLevel: Object.fromEntries(result.details.map((detail) => [
      String(detail.level),
      detail.lines.map((line) => line.id),
    ])),
  };
}

/** All no-data nodes as { column, row, x, y }. */
export function missingNodes(grid: ElevationGrid): Array<{ column: number; row: number; x: number; y: number }> {
  const nodes: Array<{ column: number; row: number; x: number; y: number }> = [];
  for (let row = 0; row < grid.spec.rows; row += 1) {
    for (let column = 0; column < grid.spec.columns; column += 1) {
      if (grid.nodes[row * grid.spec.columns + column] === null) {
        nodes.push({
          column, row,
          x: grid.spec.originX + column * grid.spec.spacingX,
          y: grid.spec.originY + row * grid.spec.spacingY,
        });
      }
    }
  }
  return nodes;
}

/** CSV: one row per line vertex plus header rows describing the coordinate frame. */
export function lineCsv(result: ContourResult): string {
  const records = lineRecords(result);
  const lines: string[] = [];
  const spec = result.grid.spec;
  lines.push('# coordinate_system ground; x=east; y=south');
  lines.push(`# columns=${spec.columns}; rows=${spec.rows}; spacingX=${num(spec.spacingX)}; spacingY=${num(spec.spacingY)}; originX=${num(spec.originX)}; originY=${num(spec.originY)}`);
  lines.push('line_id,level,closed,status,status_text,vertex_index,x,y,edge_key');
  for (const record of records) {
    for (let index = 0; index < record.vertices.length; index += 1) {
      const point = record.vertices[index];
      const reason = record.closed
        ? 'closed'
        : record.status.kind === 'point'
          ? 'point'
          : record.status.kind === 'open'
            ? record.status.reason
            : 'closed';
      lines.push([
        record.id,
        String(record.level),
        String(record.closed),
        reason,
        csvEscape(record.statusText),
        index,
        num(point.x),
        num(point.y),
        record.edgeKeys[index] ?? '',
      ].join(','));
    }
  }
  return `${lines.join('\n')}\n`;
}

function csvEscape(text: string): string {
  return `"${text.replace(/"/g, '""')}"`;
}
