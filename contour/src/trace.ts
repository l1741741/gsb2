/**
 * Builds a contour graph from cell segments, classifies line ends, and traces
 * deterministic open / closed lines.
 *
 * A crossing is identified by its shared raster edge key. Because both cells that
 * touch an edge obtain the crossing from the same canonical function, a crossing on
 * an interior edge has exactly two incident segments (one per adjacent data cell),
 * and a crossing on the raster border or beside a no-data cell has exactly one.
 * Every component is therefore either a cycle (a genuinely closed line) or a path
 * whose two degree-one ends explain why the line was left open.
 */

import {
  type ElevationGrid,
  type Point,
  cellHasMissing,
} from './grid.ts';
import { type Segment, cellReport, parseEdgeKey } from './squares.ts';

export type EndReason = 'grid-edge' | 'missing-data';
export type BorderSide = 'north' | 'east' | 'south' | 'west';

/** Extent below which a closed loop is treated as a point contour, not a ring. */
export const DEGENERATE_EXTENT = 1e-3;

export interface LineEnd {
  key: string;
  point: Point;
  reason: EndReason;
  /** Grid border when reason is 'grid-edge'. */
  side?: BorderSide;
  /** No-data cell when reason is 'missing-data'. */
  missingCell?: { column: number; row: number };
}

export interface TracedLine {
  level: number;
  closed: boolean;
  /** Vertices in trace order; a closed loop does not repeat its first point. */
  vertices: Array<{ key: string; point: Point }>;
  ends: LineEnd[];
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  /** Ground length; a closed loop includes its closing segment. */
  length: number;
  /**
   * True when the loop encloses no ground: every vertex sits within the tie epsilon
   * of one node (an isolated node whose height equals the level, or a tiny
   * at-level plateau). Such a loop is NOT reported as a closed contour.
   */
  degenerate: boolean;
}

export interface LevelGraph {
  level: number;
  crossings: Map<string, Point>;
  /** key -> sorted neighbouring keys */
  adjacency: Map<string, string[]>;
  segments: Segment[];
}

export function compareKeys(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * All cell segments of one level, linked through shared edge keys. Duplicate pairs
 * (which should not occur) are discarded so the graph stays simple.
 */
export function buildLevelGraph(grid: ElevationGrid, level: number): LevelGraph {
  const crossings = new Map<string, Point>();
  const adjacency = new Map<string, Set<string>>();
  const segments: Segment[] = [];
  const seenPairs = new Set<string>();

  const link = (a: string, b: string, column: number, row: number) => {
    if (a === b) return;
    const pair = a < b ? `${a}|${b}` : `${b}|${a}`;
    if (seenPairs.has(pair)) return;
    seenPairs.add(pair);
    segments.push({ a, b, column, row, level });
    if (!adjacency.has(a)) adjacency.set(a, new Set());
    if (!adjacency.has(b)) adjacency.set(b, new Set());
    adjacency.get(a)!.add(b);
    adjacency.get(b)!.add(a);
  };

  for (let row = 0; row < grid.spec.rows - 1; row += 1) {
    for (let column = 0; column < grid.spec.columns - 1; column += 1) {
      const report = cellReport(grid, level, column, row);
      if (report.missing) continue;
      const byEdge = new Map<string, { key: string; point: Point }>();
      for (const cut of report.cuts) {
        byEdge.set(cut.edge, { key: cut.key, point: cut.point });
        crossings.set(cut.key, cut.point);
      }
      for (const [edgeA, edgeB] of report.segments) {
        const a = byEdge.get(edgeA);
        const b = byEdge.get(edgeB);
        if (!a || !b) {
          throw new Error(`cell (${column},${row}) level ${level}: link ${edgeA}-${edgeB} has no crossing`);
        }
        link(a.key, b.key, column, row);
      }
    }
  }

  const adjacencyList = new Map<string, string[]>();
  for (const [key, neighbours] of adjacency) {
    adjacencyList.set(key, [...neighbours].sort(compareKeys));
  }
  return { level, crossings, adjacency: adjacencyList, segments };
}

/** Cells adjacent to a crossing (one or two). */
function cellsOfEdge(grid: ElevationGrid, key: string): Array<{ column: number; row: number }> {
  const ref = parseEdgeKey(key);
  if (ref.kind === 'H') {
    const result: Array<{ column: number; row: number }> = [];
    if (ref.fixed - 1 >= 0) result.push({ column: ref.start, row: ref.fixed - 1 });
    if (ref.fixed <= grid.spec.rows - 2) result.push({ column: ref.start, row: ref.fixed });
    return result;
  }
  const result: Array<{ column: number; row: number }> = [];
  if (ref.fixed - 1 >= 0) result.push({ column: ref.fixed - 1, row: ref.start });
  if (ref.fixed <= grid.spec.columns - 2) result.push({ column: ref.fixed, row: ref.start });
  return result;
}

/**
 * Reason a crossing is an end of an open line. The crossing's degree is one, so
 * either it lies on the raster border (the line leaves the survey), or exactly one
 * of its two adjacent cells is a no-data cell (the line stops at the hole).
 */
export function endReason(grid: ElevationGrid, key: string, point: Point): LineEnd {
  const ref = parseEdgeKey(key);
  if (ref.kind === 'H') {
    if (ref.fixed === 0) return { key, point, reason: 'grid-edge', side: 'north' };
    if (ref.fixed === grid.spec.rows - 1) return { key, point, reason: 'grid-edge', side: 'south' };
  } else {
    if (ref.fixed === 0) return { key, point, reason: 'grid-edge', side: 'west' };
    if (ref.fixed === grid.spec.columns - 1) return { key, point, reason: 'grid-edge', side: 'east' };
  }
  const adjacent = cellsOfEdge(grid, key);
  const missing = adjacent.filter((cell) => cellHasMissing(grid, cell.column, cell.row));
  if (missing.length === 1) {
    return { key, point, reason: 'missing-data', missingCell: missing[0] };
  }
  throw new Error(`crossing ${key} has degree one but ${missing.length} no-data neighbours`);
}

/**
 * Trace one component. Closed components start at the canonical leftmost point and
 * run one way around; open components start at the lexicographically smaller end
 * key and run to the other end.
 */
export function traceComponent(
  graph: LevelGraph,
  grid: ElevationGrid,
  keys: string[],
  closed: boolean,
): TracedLine {
  const pointOf = (key: string): Point => {
    const point = graph.crossings.get(key);
    if (!point) throw new Error(`crossing ${key} has no ground point`);
    return point;
  };

  if (closed) {
    const start = keys.reduce((best, key) => {
      const a = pointOf(key);
      const b = pointOf(best);
      if (a.x !== b.x) return a.x < b.x ? key : best;
      if (a.y !== b.y) return a.y < b.y ? key : best;
      return compareKeys(key, best) < 0 ? key : best;
    });
    // Pick the first neighbour in key order so the direction is reproducible.
    const next = (graph.adjacency.get(start) ?? [])[0];
    if (next === undefined) throw new Error(`closed loop start ${start} has no neighbour`);

    const vertices: Array<{ key: string; point: Point }> = [];
    let previous = '';
    let current = start;
    for (let step = 0; step <= keys.length; step += 1) {
      vertices.push({ key: current, point: pointOf(current) });
      const around = graph.adjacency.get(current) ?? [];
      if (around.length !== 2) throw new Error(`closed loop hit degree ${around.length} at ${current}`);
      const following = around.find((key) => key !== previous);
      if (following === undefined) throw new Error(`closed loop stuck at ${current}`);
      previous = current;
      current = following;
      if (current === start) return finish(graph, vertices, []);
    }
    throw new Error(`closed loop did not return to ${start}`);
  }

  const ends = keys
    .filter((key) => (graph.adjacency.get(key)?.length ?? 0) === 1)
    .sort(compareKeys);
  if (ends.length !== 2) throw new Error(`open path has ${ends.length} ends; expected 2`);

  const vertices: Array<{ key: string; point: Point }> = [];
  let previous = '';
  let current = ends[0];
  for (let step = 0; step <= keys.length; step += 1) {
    vertices.push({ key: current, point: pointOf(current) });
    const around = graph.adjacency.get(current) ?? [];
    if (around.length === 1) {
      if (vertices.length === 1) {
        // The first end has exactly one neighbour; walk to it instead of stopping.
        previous = current;
        current = around[0];
        continue;
      }
      break;
    }
    if (around.length !== 2) throw new Error(`open path hit degree ${around.length} at ${current}`);
    const next = around.find((key) => key !== previous);
    if (next === undefined) throw new Error(`open path stuck at ${current}`);
    previous = current;
    current = next;
  }
  const lineEnds = [endReason(grid, ends[0], pointOf(ends[0])), endReason(grid, ends[1], pointOf(ends[1]))];
  return finish(graph, vertices, lineEnds);
}

function finish(
  graph: LevelGraph,
  vertices: Array<{ key: string; point: Point }>,
  ends: LineEnd[],
): TracedLine {
  let length = 0;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let index = 0; index < vertices.length; index += 1) {
    const point = vertices[index].point;
    minX = Math.min(minX, point.x);
    minY = Math.min(minY, point.y);
    maxX = Math.max(maxX, point.x);
    maxY = Math.max(maxY, point.y);
    if (index < vertices.length - 1) {
      length += Math.hypot(vertices[index + 1].point.x - point.x, vertices[index + 1].point.y - point.y);
    }
  }
  const closed = ends.length === 0;
  if (closed && vertices.length > 1) {
    const last = vertices[vertices.length - 1].point;
    const first = vertices[0].point;
    length += Math.hypot(first.x - last.x, first.y - last.y);
  }
  const width = maxX - minX;
  const height = maxY - minY;
  // A loop is degenerate when its whole extent is the tie epsilon (one node's
  // immediate neighbourhood). Its area would be zero.
  const degenerate = closed && Math.max(width, height) < DEGENERATE_EXTENT;
  return { level: graph.level, closed, vertices, ends, minX, minY, maxX, maxY, length, degenerate };
}

/**
 * Every component of a level graph, traced, then sorted by (level, start X, start Y,
 * start key) and finally by bounding box. The sort makes numbering reproducible.
 */
export function traceLevel(graph: LevelGraph, grid: ElevationGrid): TracedLine[] {
  const visited = new Set<string>();
  const traced: TracedLine[] = [];
  const allKeys = [...graph.crossings.keys()].sort(compareKeys);
  for (const key of allKeys) {
    if (visited.has(key)) continue;
    const stack = [key];
    const keys: string[] = [];
    while (stack.length > 0) {
      const current = stack.pop()!;
      if (visited.has(current)) continue;
      visited.add(current);
      keys.push(current);
      for (const next of graph.adjacency.get(current) ?? []) {
        if (!visited.has(next)) stack.push(next);
      }
    }
    const degreeOne = keys.filter((member) => (graph.adjacency.get(member)?.length ?? 0) === 1);
    const closed = degreeOne.length === 0;
    traced.push(traceComponent(graph, grid, keys, closed));
  }
  return traced.sort(compareLines);
}

function compareLines(a: TracedLine, b: TracedLine): number {
  if (a.level !== b.level) return a.level - b.level;
  const av = a.vertices[0];
  const bv = b.vertices[0];
  if (av.point.x !== bv.point.x) return av.point.x - bv.point.x;
  if (av.point.y !== bv.point.y) return av.point.y - bv.point.y;
  if (av.key !== bv.key) return compareKeys(av.key, bv.key);
  return a.vertices.length - b.vertices.length;
}

/** Grid nodes that are touching a no-data node: reported as "hole" diagnostics. */
export function missingCells(grid: ElevationGrid): Array<{ column: number; row: number }> {
  const result: Array<{ column: number; row: number }> = [];
  for (let row = 0; row < grid.spec.rows - 1; row += 1) {
    for (let column = 0; column < grid.spec.columns - 1; column += 1) {
      if (cellHasMissing(grid, column, row)) result.push({ column, row });
    }
  }
  return result;
}
