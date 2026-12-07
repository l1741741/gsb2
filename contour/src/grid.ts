/**
 * Elevation raster model and shared ground-coordinate conventions.
 *
 * Ground frame used by every output (JSON, CSV, SVG, preview):
 *   - node (column c, row r) sits at (originX + c * spacingX, originY + r * spacingY);
 *   - row 0 is the northern row (smaller Y), row index grows to the south (larger Y);
 *   - column index grows to the east (larger X);
 *   - a cell (column c, row r) is the square between nodes (c,r), (c+1,r),
 *     (c,r+1) and (c+1,r+1); its corners are TL, TR, BR, BL in that order;
 *   - node values are stored row-major: nodes[r * columns + c].
 *
 * Missing data is represented internally as `null`; the input file may choose any
 * marker value, which the parser replaces with `null`.
 */

export type Missing = null;
export type Sample = number | Missing;

export interface GridSpec {
  /** Number of node columns. A raster with `columns` nodes has `columns - 1` cells. */
  columns: number;
  /** Number of node rows. A raster with `rows` nodes has `rows - 1` cells. */
  rows: number;
  /** Ground distance (metres) between neighbouring node columns. */
  spacingX: number;
  /** Ground distance (metres) between neighbouring node rows. */
  spacingY: number;
  /** Ground X of node column 0. */
  originX: number;
  /** Ground Y of node row 0. */
  originY: number;
}

export interface ElevationGrid {
  spec: GridSpec;
  /** Row-major node samples in the shared ground frame. */
  nodes: Sample[];
  /** The marker value that was used in the source file, for provenance/debugging only. */
  missingMarker?: string;
  /** Optional name for fixtures. */
  name?: string;
}

export interface Point {
  x: number;
  y: number;
}

export type Edge = 'top' | 'right' | 'bottom' | 'left';

export const CORNER_NAMES = ['TL', 'TR', 'BR', 'BL'] as const;
export type CornerName = (typeof CORNER_NAMES)[number];
export const EDGE_NAMES: readonly Edge[] = ['top', 'right', 'bottom', 'left'];

export function assertFinite(value: number, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${name} must be a finite number`);
  }
  return value;
}

export function isMissing(value: Sample): value is Missing {
  return value === null || (typeof value === 'number' && Number.isNaN(value));
}

export function gridWidth(spec: GridSpec): number {
  return (spec.columns - 1) * spec.spacingX;
}

export function gridHeight(spec: GridSpec): number {
  return (spec.rows - 1) * spec.spacingY;
}

export function cellCountX(spec: GridSpec): number {
  return spec.columns - 1;
}

export function cellCountY(spec: GridSpec): number {
  return spec.rows - 1;
}

/** Exact ground position of a node. Always origin + index*spacing: never accumulated. */
export function nodeGround(spec: GridSpec, column: number, row: number): Point {
  return {
    x: spec.originX + column * spec.spacingX,
    y: spec.originY + row * spec.spacingY,
  };
}

export function nodeIndex(spec: GridSpec, column: number, row: number): number {
  return row * spec.columns + column;
}

export function valueAt(grid: ElevationGrid, column: number, row: number): Sample {
  const { spec } = grid;
  if (column < 0 || row < 0 || column >= spec.columns || row >= spec.rows) return null;
  return grid.nodes[nodeIndex(spec, column, row)];
}

/** The four corner samples of a cell (TL, TR, BR, BL), or null when out of bounds. */
export function cellCorners(grid: ElevationGrid, column: number, row: number): [Sample, Sample, Sample, Sample] | null {
  const { spec } = grid;
  if (column < 0 || row < 0 || column >= cellCountX(spec) || row >= cellCountY(spec)) return null;
  return [
    valueAt(grid, column, row),
    valueAt(grid, column + 1, row),
    valueAt(grid, column + 1, row + 1),
    valueAt(grid, column, row + 1),
  ];
}

export function cellHasMissing(grid: ElevationGrid, column: number, row: number): boolean {
  const corners = cellCorners(grid, column, row);
  return corners === null || corners.some(isMissing);
}

/** Ground bounding box of the raster nodes. */
export function gridBounds(spec: GridSpec): { minX: number; minY: number; maxX: number; maxY: number } {
  return {
    minX: spec.originX,
    minY: spec.originY,
    maxX: spec.originX + gridWidth(spec),
    maxY: spec.originY + gridHeight(spec),
  };
}

// ---------------------------------------------------------------------------
// Construction / validation
// ---------------------------------------------------------------------------

export interface GridInput {
  columns: number;
  rows: number;
  spacingX: number;
  spacingY: number;
  originX?: number;
  originY?: number;
  /** Row-major values; a number equal to the missing marker (or null) means no data. */
  values: Array<number | Missing>;
  missingMarker?: Missing | number;
  name?: string;
}

export interface LevelsInput {
  levels?: number[];
  levelStart?: number;
  levelStep?: number;
  levelCount?: number;
  /** Optional inclusive upper bound; levels <= stop are kept. */
  levelStop?: number;
}

/**
 * Build a validated grid. The input missing marker is normalised to `null`.
 * All numeric fields must be finite; the raster must have at least 2x2 nodes.
 */
export function buildGrid(input: GridInput): ElevationGrid {
  const columns = Math.floor(assertFinite(input.columns, 'columns'));
  const rows = Math.floor(assertFinite(input.rows, 'rows'));
  if (columns < 2 || rows < 2) throw new RangeError('columns and rows must both be >= 2');
  const spacingX = assertFinite(input.spacingX, 'spacingX');
  const spacingY = assertFinite(input.spacingY, 'spacingY');
  if (spacingX <= 0 || spacingY <= 0) throw new RangeError('spacingX and spacingY must be positive');
  const originX = input.originX === undefined ? 0 : assertFinite(input.originX, 'originX');
  const originY = input.originY === undefined ? 0 : assertFinite(input.originY, 'originY');

  if (!Array.isArray(input.values)) throw new TypeError('values must be an array');
  if (input.values.length !== columns * rows) {
    throw new RangeError(`values length ${input.values.length} does not match columns*rows = ${columns * rows}`);
  }
  const marker = input.missingMarker === undefined ? null : input.missingMarker;
  if (marker !== null && typeof marker !== 'number') throw new TypeError('missingMarker must be null or a number');
  if (typeof marker === 'number' && !Number.isFinite(marker)) {
    throw new TypeError('missingMarker must be finite or null');
  }

  const nodes: Sample[] = [];
  for (const raw of input.values) {
    if (raw === null || raw === undefined) {
      nodes.push(null);
      continue;
    }
    if (typeof raw !== 'number' || !Number.isFinite(raw)) {
      throw new TypeError('every value must be a finite number or the missing marker');
    }
    if (marker !== null && raw === marker) {
      nodes.push(null);
    } else {
      nodes.push(raw);
    }
  }

  return {
    spec: { columns, rows, spacingX, spacingY, originX, originY },
    nodes,
    missingMarker: marker === null ? 'null' : String(marker),
    ...(input.name === undefined ? {} : { name: input.name }),
  };
}

/**
 * Normalise a set of iso heights: finite, duplicate-free, ascending.
 * Levels may come from an explicit list, from start + step + count, or from a
 * start/stop/step range. Passing several forms is allowed; the union is used.
 */
export function resolveLevels(input: LevelsInput): number[] {
  const collected: number[] = [];

  if (input.levels !== undefined) {
    if (!Array.isArray(input.levels) || input.levels.length === 0) {
      throw new TypeError('levels must be a non-empty array when provided');
    }
    for (const level of input.levels) collected.push(assertFinite(level, 'level'));
  }

  const hasRange = input.levelStart !== undefined;
  const hasStep = input.levelStep !== undefined;
  if (hasRange || hasStep || input.levelCount !== undefined || input.levelStop !== undefined) {
    if (input.levelStart === undefined) throw new TypeError('levelStart is required for a generated level range');
    const start = assertFinite(input.levelStart, 'levelStart');
    if (input.levelStep !== undefined) assertFinite(input.levelStep, 'levelStep');
    const step = input.levelStep === undefined ? 1 : (input.levelStep as number);
    if (step <= 0) throw new RangeError('levelStep must be positive');
    const count = input.levelCount === undefined ? undefined : Math.floor(assertFinite(input.levelCount, 'levelCount'));
    if (count !== undefined && count < 1) throw new RangeError('levelCount must be >= 1');
    const stop = input.levelStop === undefined ? undefined : assertFinite(input.levelStop, 'levelStop');
    if (stop !== undefined && stop < start) throw new RangeError('levelStop must be >= levelStart');
    if (count === undefined && stop === undefined) {
      throw new TypeError('a generated level range needs levelCount and/or levelStop');
    }

    // Count levels with index arithmetic so floating-step errors do not change the count.
    const total = count ?? Math.floor((stop as number - start) / step + 1e-9) + 1;
    for (let i = 0; i < total; i += 1) {
      const value = start + i * step;
      if (stop !== undefined && value > stop + 1e-9) break;
      collected.push(value);
    }
  }

  if (collected.length === 0) throw new TypeError('at least one level is required');
  const sorted = [...collected].sort((a, b) => a - b);
  const unique: number[] = [];
  for (const value of sorted) {
    if (unique.length === 0 || value !== unique[unique.length - 1]) unique.push(value);
  }
  return unique;
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

/** Compact fixed-point number used in preview labels and SVG attributes. Never used for geometry. */
export function formatNumber(value: number, digits = 3): string {
  if (!Number.isFinite(value)) return 'n/a';
  const fixed = value.toFixed(digits);
  return fixed.includes('.') ? fixed.replace(/\.?0+$/, '') : fixed;
}

/** Common coordinate-system block embedded in every export. */
export function coordinateSystem(spec: GridSpec) {
  return {
    place: 'ground',
    xAxis: 'east',
    yAxis: 'south',
    columns: spec.columns,
    rows: spec.rows,
    spacingX: spec.spacingX,
    spacingY: spec.spacingY,
    originX: spec.originX,
    originY: spec.originY,
    extent: gridBounds(spec),
  };
}
