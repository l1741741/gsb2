/**
 * Declarative job runner shared by the CLI and the browser preview.
 *
 * A job is plain JSON so it can be stored, diffed and re-run:
 * {
 *   "grid": {
 *     "columns": 8, "rows": 8,
 *     "spacingX": 1, "spacingY": 1,
 *     "originX": 0, "originY": 0,
 *     "missingMarker": -9999,
 *     "values": [[...], ...]            // rows or a flat row-major array
 *   },
 *   "levels": [5, 6]                    // or "levelStart"/"levelStep"/"levelCount"
 * }
 */

import { type ElevationGrid, buildGrid, resolveLevels, type LevelsInput } from './grid.ts';
import { type ContourResult, analyseLevels } from './contour.ts';

export interface JobGridInput {
  columns?: number;
  rows?: number;
  spacing?: number;
  spacingX?: number;
  spacingY?: number;
  originX?: number;
  originY?: number;
  missingMarker?: number | null;
  /** Row-major nested arrays (rows) or a flat array of columns*rows values. */
  values: Array<Array<number | null>> | Array<number | null>;
  name?: string;
}

export interface JobInput {
  grid: JobGridInput;
  levels?: number[];
  levelStart?: number;
  levelStep?: number;
  levelCount?: number;
  levelStop?: number;
}

export function gridFromJob(job: JobGridInput): ElevationGrid {
  const values = flattenValues(job.values);
  const rows = job.rows ?? (Array.isArray(job.values[0]) ? job.values.length : undefined);
  const columns = job.columns ?? (rows !== undefined && Array.isArray(job.values[0])
    ? (job.values[0] as Array<number | null>).length
    : undefined);
  if (rows === undefined) throw new TypeError('grid.rows is required for a flat values array');
  if (columns === undefined) throw new TypeError('grid.columns is required for a flat values array');
  if (!Array.isArray(job.values[0]) && columns * rows !== (job.values as Array<number | null>).length) {
    throw new RangeError('flat values length does not match columns*rows');
  }
  if (Array.isArray(job.values[0])) {
    // Nested rows must be rectangular.
    for (const row of job.values as Array<Array<number | null>>) {
      if (!Array.isArray(row) || row.length !== columns) throw new RangeError('every values row must have the same length');
    }
  }
  const spacingX = job.spacingX ?? job.spacing ?? 1;
  const spacingY = job.spacingY ?? job.spacing ?? 1;
  return buildGrid({
    columns,
    rows,
    spacingX,
    spacingY,
    originX: job.originX,
    originY: job.originY,
    values,
    missingMarker: job.missingMarker ?? null,
    name: job.name,
  });
}

function flattenValues(values: JobGridInput['values']): Array<number | null> {
  if (!Array.isArray(values) || values.length === 0) throw new TypeError('grid.values must be a non-empty array');
  const first = values[0];
  if (Array.isArray(first)) {
    return (values as Array<Array<number | null>>).flatMap((row) => row.map((value) => (value === undefined ? null : value)));
  }
  return (values as Array<number | null>).map((value) => (value === undefined ? null : value));
}

export function levelsFromJob(job: JobInput): number[] {
  const levelInput: LevelsInput = {
    levels: job.levels,
    levelStart: job.levelStart,
    levelStep: job.levelStep,
    levelCount: job.levelCount,
    levelStop: job.levelStop,
  };
  return resolveLevels(levelInput);
}

export function runJob(job: JobInput): ContourResult {
  const grid = gridFromJob(job.grid);
  return analyseLevels(grid, levelsFromJob(job));
}
