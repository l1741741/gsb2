/**
 * Top-level contouring API: grid + levels -> cells, lines, stable ids, warnings.
 *
 * Ids are assigned once, after all levels are traced, by sorting on
 * (level, start X, start Y, start key, vertex count). Reopening the same input
 * therefore reproduces the same ids, the same segment joins and the same
 * crossing coordinates.
 */

import {
  type ElevationGrid,
  type LevelsInput,
  type Point,
  resolveLevels,
} from './grid.ts';
import { type CellReport, type Segment, cellReport } from './squares.ts';
import {
  type LevelGraph,
  type TracedLine,
  buildLevelGraph,
  missingCells,
  traceLevel,
} from './trace.ts';

export type LineStatus =
  | { kind: 'closed' }
  | { kind: 'open'; reason: 'grid-edge'; side: 'north' | 'east' | 'south' | 'west' }
  | { kind: 'open'; reason: 'missing-data'; cell: { column: number; row: number } }
  | { kind: 'point'; note: string };

export interface ContourLine {
  id: number;
  level: number;
  closed: boolean;
  /** Ground points in order. A closed line omits its repeated first point. */
  vertices: Point[];
  /** Shared edge keys of the vertices; useful for auditing joins. */
  vertexKeys: string[];
  /** Why the line is open; a closed line has kind 'closed'. */
  status: LineStatus;
  bounds: { minX: number; minY: number; maxX: number; maxY: number };
  length: number;
}

export interface LevelDetail {
  level: number;
  cells: CellReport[];
  graph: LevelGraph;
  lines: ContourLine[];
  crossingCount: number;
  closedCount: number;
  openCount: number;
  pointCount: number;
}

export interface ContourResult {
  grid: ElevationGrid;
  levels: number[];
  details: LevelDetail[];
  lines: ContourLine[];
  warnings: string[];
  summary: {
    levels: number;
    cells: number;
    contourLines: number;
    closedLines: number;
    openLines: number;
    missingCells: number;
    segments: number;
    borderEnds: number;
    holeEnds: number;
    /** Isolated at-level node loops; reported for transparency, never closed rings. */
    pointLines: number;
  };
}

function toStatus(line: TracedLine): LineStatus {
  if (line.degenerate) {
    const point = line.vertices[0].point;
    return {
      kind: 'point',
      note: `等值恰好停在一个孤立节点 (${point.x}, ${point.y})：环内无地面，不计为闭环。`,
    };
  }
  if (line.closed) return { kind: 'closed' };
  const end = line.ends[0];
  if (end.reason === 'grid-edge') {
    return { kind: 'open', reason: 'grid-edge', side: end.side ?? 'north' };
  }
  return {
    kind: 'open',
    reason: 'missing-data',
    cell: end.missingCell ?? { column: -1, row: -1 },
  };
}

function toContourLine(line: TracedLine, id: number): ContourLine {
  const effectiveClosed = line.closed && !line.degenerate;
  return {
    id,
    level: line.level,
    closed: effectiveClosed,
    vertices: line.vertices.map((vertex) => vertex.point),
    vertexKeys: line.vertices.map((vertex) => vertex.key),
    status: toStatus(line),
    bounds: { minX: line.minX, minY: line.minY, maxX: line.maxX, maxY: line.maxY },
    length: line.length,
  };
}

function compareTraced(a: TracedLine, b: TracedLine): number {
  if (a.level !== b.level) return a.level - b.level;
  // Degenerate point contours sort last within their level: they are diagnostics,
  // not real rings, and must not disturb the numbering of real lines.
  if (a.degenerate !== b.degenerate) return a.degenerate ? 1 : -1;
  const av = a.vertices[0];
  const bv = b.vertices[0];
  if (av.point.x !== bv.point.x) return av.point.x - bv.point.x;
  if (av.point.y !== bv.point.y) return av.point.y - bv.point.y;
  if (av.key !== bv.key) return av.key < bv.key ? -1 : 1;
  return a.vertices.length - b.vertices.length;
}

/**
 * Analyse a grid for an explicit, ascending level list. The specification and
 * levels must already be resolved; all output uses that one ground frame.
 */
export function analyseLevels(grid: ElevationGrid, levels: number[]): ContourResult {
  if (!Array.isArray(levels) || levels.length === 0) throw new TypeError('at least one level is required');
  const cellsPerLevel = (grid.spec.columns - 1) * (grid.spec.rows - 1);
  const holes = missingCells(grid);

  const warnings: string[] = [];
  const tracedPerLevel: TracedLine[][] = [];
  const detailCells: CellReport[][] = [];
  const graphs: LevelGraph[] = [];

  for (const level of levels) {
    const cells: CellReport[] = [];
    for (let row = 0; row < grid.spec.rows - 1; row += 1) {
      for (let column = 0; column < grid.spec.columns - 1; column += 1) {
        cells.push(cellReport(grid, level, column, row));
      }
    }
    for (let row = 0; row < grid.spec.rows; row += 1) {
      for (let column = 0; column < grid.spec.columns; column += 1) {
        const value = grid.nodes[row * grid.spec.columns + column];
        if (typeof value === 'number' && value === level) {
          warnings.push(`等值 ${level} 恰好落在节点 (${column},${row}) 上：按“等于即高侧”归属，交点被挤到相邻边内。`);
        }
      }
    }
    for (const cell of cells) {
      if (!cell.missing && cell.flatEdges.length > 0) {
        warnings.push(`等值 ${level}：格 (${cell.column},${cell.row}) 的 ${cell.flatEdges.join('、')} 为平边，两端等于等值，整边按高侧归属。`);
      }
      if (cell.saddle !== 'none') {
        warnings.push(`等值 ${level}：格 (${cell.column},${cell.row}) 是鞍形格，中心均值 ${cell.centre}，按“${cell.saddle === 'high-joined' ? '高角连通' : '低角连通'}”解歧。`);
      }
    }
    const graph = buildLevelGraph(grid, level);
    const traced = traceLevel(graph, grid);
    graphs.push(graph);
    detailCells.push(cells);
    tracedPerLevel.push(traced);
  }

  // Stable ids: sort every traced line from every level, then number.
  const allTraced: TracedLine[] = tracedPerLevel.flat();
  allTraced.sort(compareTraced);
  const lines: ContourLine[] = allTraced.map((line, index) => toContourLine(line, index + 1));

  const details: LevelDetail[] = levels.map((level, index) => {
    const levelLines = lines.filter((line) => line.level === level);
    const graph = graphs[index];
    return {
      level,
      cells: detailCells[index],
      graph,
      lines: levelLines,
      crossingCount: graph.crossings.size,
      closedCount: levelLines.filter((line) => line.closed).length,
      openCount: levelLines.filter((line) => !line.closed && line.status.kind !== 'point').length,
      pointCount: levelLines.filter((line) => line.status.kind === 'point').length,
    };
  });

  const pointLines = lines.filter((line) => line.status.kind === 'point').length;
  const closedLines = lines.filter((line) => line.closed).length;
  // Every reported line is exactly one of closed / open / point; open = not closed and not point.
  const openLines = lines.filter((line) => !line.closed && line.status.kind !== 'point').length;
  const borderEnds = lines.filter((line) =>
    line.status.kind === 'open' && line.status.reason === 'grid-edge').length;
  const holeEnds = lines.filter((line) =>
    line.status.kind === 'open' && line.status.reason === 'missing-data').length;

  if (holes.length > 0) {
    warnings.push(`有 ${holes.length} 个含缺数据的格：穿过这些格的等高线保持开口。`);
  }
  if (pointLines > 0) {
    warnings.push(`有 ${pointLines} 条等高线收成一个孤立节点：只记录点位，不按闭环出图。`);
  }
  if (lines.length === 0) {
    warnings.push('所列等值都没有穿过格网：没有等高线。请检查等值高度与高程数据。');
  }

  return {
    grid,
    levels,
    details,
    lines,
    warnings,
    summary: {
      levels: levels.length,
      cells: cellsPerLevel,
      contourLines: lines.length,
      closedLines,
      openLines,
      missingCells: holes.length,
      segments: graphs.reduce((sum, graph) => sum + graph.segments.length, 0),
      borderEnds,
      holeEnds,
      pointLines,
    },
  };
}

export interface ContourInput {
  grid: ElevationGrid;
  /** Either an explicit sorted level list or a level-range description. */
  levels?: number[] | LevelsInput;
}

/** Convenience wrapper: grid plus a level list or a start/step/count description. */
export function contour(input: ContourInput): ContourResult {
  const levels = input.levels === undefined
    ? resolveLevels({ levelStart: 0, levelStep: 1, levelCount: 1 })
    : Array.isArray(input.levels)
      ? resolveLevels({ levels: input.levels })
      : resolveLevels(input.levels);
  return analyseLevels(input.grid, levels);
}

export type { CellReport, Segment, TracedLine, LevelGraph, Point };
