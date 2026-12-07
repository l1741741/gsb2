/**
 * Marching squares: shared-edge crossings, cell classification, saddle resolution.
 *
 * Geometry conventions (see grid.ts):
 *   cell (c,r) corners are TL=(c,r), TR=(c+1,r), BR=(c+1,r+1), BL=(c,r+1);
 *   cell edges are top (TL-TR), right (TR-BR), bottom (BR-BL), left (BL-TL).
 *   Ground X grows east, ground Y grows south; SVG/canvas Y also grows downward,
 *   so a shared ground frame needs no vertical flip on export.
 *
 * Tie rule (one rule for vertices, flat edges and saddle centres):
 *   A node whose height EQUALS the level belongs to the high side (`>= level`).
 *   Consequences:
 *     - an edge whose two end nodes both equal the level is high and carries no
 *       crossing. The contour never runs along a flat edge, so a shared edge
 *       never receives two lines;
 *     - a crossing is strictly between two nodes. When the interpolation would
 *       land exactly on an at-level node, it is displaced by `TIE_EPSILON`
 *       (a fraction of the edge) toward the below-level neighbour. The at-level
 *       node stays owned by the high side without yielding a zero-length
 *       segment that several cells could share;
 *     - a saddle centre average equal to the level counts as high, so the high
 *       corners are joined through the cell centre.
 *
 * Shared edges: each raster edge has a canonical key and canonical direction
 * (increasing column on horizontal edges, increasing row on vertical edges).
 * Both adjacent cells obtain the crossing from the same function, so the points
 * are bit-identical and the trace graph uses the shared key. No edge is emitted
 * twice.
 */

import {
  type CornerName,
  type Edge,
  type ElevationGrid,
  type Point,
  type Sample,
  cellCorners,
  isMissing,
  nodeGround,
  valueAt,
} from './grid.ts';

/** Fraction of an edge used to keep a crossing off an at-level node. Geometry only. */
export const TIE_EPSILON = 1e-6;

export interface EdgeRef {
  /** 'H': horizontal raster edge on node row `fixed`, from node column `start`. */
  kind: 'H' | 'V';
  /** Node row for H edges, node column for V edges. */
  fixed: number;
  /** Node column (H) or node row (V) of the edge's first node. */
  start: number;
}

export interface Crossing {
  key: string;
  point: Point;
  startValue: number;
  endValue: number;
  startCorner: CornerName;
  endCorner: CornerName;
  /** Canonical interpolation parameter in [0,1] (after tie displacement). */
  t: number;
}

export interface CellCut {
  edge: Edge;
  key: string;
  point: Point;
  /** Interpolation parameter as seen from this cell's edge direction. */
  t: number;
  from: CornerName;
  to: CornerName;
  fromValue: number;
  toValue: number;
}

export interface CellReport {
  column: number;
  row: number;
  level: number;
  corners: [Sample, Sample, Sample, Sample];
  missing: boolean;
  /** Bit mask of corners >= level: TL=1, TR=2, BR=4, BL=8; -1 when missing. */
  mask: number;
  /** Average of the four corners; null when missing. */
  centre: number | null;
  /** 'high-joined' / 'low-joined' for saddles; 'none' otherwise. */
  saddle: 'none' | 'high-joined' | 'low-joined';
  /** Edges whose two nodes both equal the level (high, hence no crossing). */
  flatEdges: Edge[];
  cuts: CellCut[];
  /** Cell edges joined inside this cell. */
  segments: Array<[Edge, Edge]>;
  /** Short Chinese explanation used by the preview. */
  explanation: string;
}

export interface Segment {
  a: string;
  b: string;
  column: number;
  row: number;
  level: number;
}

// ---------------------------------------------------------------------------
// Edge keys
// ---------------------------------------------------------------------------

export function edgeKey(ref: EdgeRef): string {
  return `${ref.kind}${ref.fixed}:${ref.start}`;
}

export function parseEdgeKey(key: string): EdgeRef {
  const kind = key[0] as 'H' | 'V';
  const [fixedText, startText] = key.slice(1).split(':');
  return { kind, fixed: Number(fixedText), start: Number(startText) };
}

/** Canonical crossing of one raster edge; null when a node is missing or both sides agree. */
export function crossingForEdge(grid: ElevationGrid, level: number, ref: EdgeRef): Crossing | null {
  const { spec } = grid;
  const startNode = ref.kind === 'H'
    ? { column: ref.start, row: ref.fixed }
    : { column: ref.fixed, row: ref.start };
  const endNode = ref.kind === 'H'
    ? { column: ref.start + 1, row: ref.fixed }
    : { column: ref.fixed, row: ref.start + 1 };
  const startValue = valueAt(grid, startNode.column, startNode.row);
  const endValue = valueAt(grid, endNode.column, endNode.row);
  if (isMissing(startValue) || isMissing(endValue)) return null;
  const startHigh = startValue >= level;
  const endHigh = endValue >= level;
  if (startHigh === endHigh) return null;

  const denominator = endValue - startValue;
  let t = (level - startValue) / denominator;
  if (startValue === level) t = TIE_EPSILON;
  else if (endValue === level) t = 1 - TIE_EPSILON;

  const startGround = nodeGround(spec, startNode.column, startNode.row);
  const point: Point = ref.kind === 'H'
    ? { x: startGround.x + t * spec.spacingX, y: startGround.y }
    : { x: startGround.x, y: startGround.y + t * spec.spacingY };

  return {
    key: edgeKey(ref),
    point,
    startValue,
    endValue,
    startCorner: 'TL',
    endCorner: ref.kind === 'H' ? 'TR' : 'BL',
    t,
  };
}

// ---------------------------------------------------------------------------
// Cell tables
// ---------------------------------------------------------------------------

/** Cell edges in visual order with their directed corner pairs. */
function cellEdgeRefs(column: number, row: number): Array<{
  edge: Edge; ref: EdgeRef; from: CornerName; to: CornerName;
}> {
  return [
    { edge: 'top', ref: { kind: 'H', fixed: row, start: column }, from: 'TL', to: 'TR' },
    { edge: 'right', ref: { kind: 'V', fixed: column + 1, start: row }, from: 'TR', to: 'BR' },
    { edge: 'bottom', ref: { kind: 'H', fixed: row + 1, start: column }, from: 'BL', to: 'BR' },
    { edge: 'left', ref: { kind: 'V', fixed: column, start: row }, from: 'TL', to: 'BL' },
  ];
}const CORNER_INDEX: Record<CornerName, number> = { TL: 0, TR: 1, BR: 2, BL: 3 };

/** The two cell edges flanking each corner, in clockwise order. */
const CORNER_EDGES: Array<[Edge, Edge]> = [
  ['top', 'left'],    // TL
  ['top', 'right'],   // TR
  ['right', 'bottom'], // BR
  ['bottom', 'left'], // BL
];

/**
 * Non-saddle segment table, derived from the corner mask so it cannot be hand-typed
 * wrong. For each mask with exactly two crossings, the two crossing edges are joined.
 * Masks 5 and 10 (diagonal high corners) are saddles and resolved per cell.
 */
export const LONELY_LINKS: ReadonlyArray<Array<[Edge, Edge]>> = (() => {
  const table: Array<Array<[Edge, Edge]>> = [];
  for (let mask = 0; mask < 16; mask += 1) {
    const high = [0, 1, 2, 3].map((corner) => (mask & (1 << corner)) !== 0);
    const crossings: Array<Edge> = [];
    // top edge TL-TR
    if (high[0] !== high[1]) crossings.push('top');
    // right edge TR-BR
    if (high[1] !== high[2]) crossings.push('right');
    // bottom edge BR-BL
    if (high[2] !== high[3]) crossings.push('bottom');
    // left edge BL-TL
    if (high[3] !== high[0]) crossings.push('left');
    table.push(crossings.length === 2 && mask !== 5 && mask !== 10 ? [[crossings[0], crossings[1]]] : []);
  }
  return table;
})();

export function cornerName(index: number): CornerName {
  return (['TL', 'TR', 'BR', 'BL'] as const)[index];
}

/**
 * Full report for one cell at one level. Missing cells carry no crossings, so a
 * no-data hole becomes an open end in the contour.
 */
export function cellReport(grid: ElevationGrid, level: number, column: number, row: number): CellReport {
  const corners = cellCorners(grid, column, row);
  if (corners === null) throw new RangeError(`cell (${column},${row}) is outside the raster`);
  if (corners.some(isMissing)) {
    return {
      column, row, level, corners,
      missing: true,
      mask: -1,
      centre: null,
      saddle: 'none',
      flatEdges: [],
      cuts: [],
      segments: [],
      explanation: '缺数据格：不产生线段，等高线在此开口。',
    };
  }

  const values = corners as [number, number, number, number];
  let mask = 0;
  for (let index = 0; index < 4; index += 1) {
    if (values[index] >= level) mask |= 1 << index;
  }
  const centre = (values[0] + values[1] + values[2] + values[3]) / 4;

  const cuts: CellCut[] = [];
  const flatEdges: Edge[] = [];
  for (const { edge, ref, from, to } of cellEdgeRefs(column, row)) {
    const fromValue = values[CORNER_INDEX[from]];
    const toValue = values[CORNER_INDEX[to]];
    if (fromValue === level && toValue === level) flatEdges.push(edge);
    const crossing = crossingForEdge(grid, level, ref);
    if (crossing === null) continue;
    cuts.push({
      edge, key: crossing.key, point: crossing.point, t: crossing.t,
      from, to, fromValue, toValue,
    });
  }

  let saddle: CellReport['saddle'] = 'none';
  let segments: Array<[Edge, Edge]>;
  if (mask === 5 || mask === 10) {
    const highJoined = centre >= level;
    saddle = highJoined ? 'high-joined' : 'low-joined';
    const highCorners = [0, 1, 2, 3].filter((index) => values[index] >= level);
    const lowCorners = [0, 1, 2, 3].filter((index) => values[index] < level);
    segments = aroundCorners(highJoined ? lowCorners : highCorners);
  } else {
    segments = LONELY_LINKS[mask] ?? [];
  }

  return {
    column, row, level, corners,
    missing: false,
    mask,
    centre,
    saddle,
    flatEdges,
    cuts,
    segments,
    explanation: explainCell(level, values, centre, mask, saddle, segments, flatEdges),
  };
}

function aroundCorners(corners: number[]): Array<[Edge, Edge]> {
  return corners.map((corner) => CORNER_EDGES[corner]);
}

function fmt(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(3).replace(/\.?0+$/, '');
}

function explainCell(
  level: number,
  values: [number, number, number, number],
  centre: number,
  mask: number,
  saddle: CellReport['saddle'],
  segments: Array<[Edge, Edge]>,
  flatEdges: Edge[],
): string {
  const head = `TL=${fmt(values[0])} TR=${fmt(values[1])} BR=${fmt(values[2])} BL=${fmt(values[3])}，中心均值 ${fmt(centre)}，等值 ${fmt(level)}。`;
  const parts = [head];
  if (mask === 5 || mask === 10) {
    const diagonal = mask === 5 ? 'TL 与 BR' : 'TR 与 BL';
    parts.push(
      `鞍形格：对角 ${diagonal} 不低于等值。中心均值 ${centre >= level ? '≥' : '<'} 等值，`
      + (saddle === 'high-joined' ? '高角经中心连通，线绕低角分成两段。' : '高角被中心分开，线绕高角各走一段。'),
    );
  } else if (mask === 0) {
    parts.push('四角都低于等值，无线段。');
  } else if (mask === 15) {
    parts.push('四角都不低于等值，无线段。');
  }
  if (flatEdges.length > 0) {
    parts.push(`平边 ${flatEdges.join('、')} 两端都等于等值，按“等于即高侧”归属，不产生交点。`);
  }
  const label = segments.map(([a, b]) => `${a}–${b}`);
  parts.push(label.length > 0 ? `格内连线：${label.join('，')}。` : '格内无连线。');
  return parts.join('');
}
