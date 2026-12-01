// Core slicing logic: canonical ordering (permutation invariance), plane
// selection with explicit boundary rules, and grid rasterization.

import { add, dot, finiteNumber, normalize, planeFrame, round3, scale, sub, toVector3 } from './math.js';

export const BOUNDARY_RULES = Object.freeze(['closed', 'half-open', 'open']);

// Canonical order so every output is independent of the input ordering:
// identical (x, y, z, r, g, b) records still tie on their original row, which
// is the only order-sensitive field and never enters the report hash.
function compareCanonical(a, b) {
  const keys = ['x', 'y', 'z', 'r', 'g', 'b'];
  for (const key of keys) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1;
  }
  return a.row - b.row;
}

export function canonicalize(points) {
  if (!Array.isArray(points)) throw new TypeError('points must be an array');
  return points.map((point, row) => {
    if (!point || typeof point !== 'object') {
      throw new TypeError(`point at row ${row} must be an object`);
    }
    return {
      row,
      x: finiteNumber(point.x, `points[${row}].x`),
      y: finiteNumber(point.y, `points[${row}].y`),
      z: finiteNumber(point.z, `points[${row}].z`),
      r: clampChannel(point.r, `points[${row}].r`),
      g: clampChannel(point.g, `points[${row}].g`),
      b: clampChannel(point.b, `points[${row}].b`),
    };
  }).sort(compareCanonical).map((point, canonicalId) => ({ ...point, canonicalId }));
}

function clampChannel(value, name) {
  finiteNumber(value, name);
  if (value < 0 || value > 255) throw new RangeError(`${name} must be within 0..255`);
  return Math.round(value);
}

// Signed distance from a point to the plane (positive on the normal side).
export function signedDistance(point, frame) {
  return dot(sub([point.x, point.y, point.z], frame.origin), frame.normal);
}

// Boundary predicates for the slab [origin - thickness/2, origin + thickness/2]:
//   closed     => lower <= d <= upper   (default; both faces included)
//   half-open  => lower <= d <  upper  (one face included, one excluded)
//   open       => lower <  d <  upper  (both faces excluded)
// A fixed small epsilon absorbs floating-point noise on points that sit
// exactly on a face (e.g. a point on a tilted plane); it is part of the report.
// Open boundaries intentionally ignore it: a point computed as -1 +/- 1e-16
// on an open face stays excluded, which is the reviewable rule.
export const SLAB_EPSILON = 1e-9;

export function isInsideSlab(distance, halfThickness, boundaryRule) {
  if (!BOUNDARY_RULES.includes(boundaryRule)) {
    throw new RangeError(`boundaryRule must be one of ${BOUNDARY_RULES.join(', ')}`);
  }
  const lower = -halfThickness;
  const upper = halfThickness;
  const aboveLower = boundaryRule === 'open'
    ? distance > lower
    : distance >= lower - SLAB_EPSILON;
  const belowUpper = boundaryRule === 'closed'
    ? distance <= upper + SLAB_EPSILON
    : distance < upper;
  return aboveLower && belowUpper;
}

// Select the points inside the slab and attach slice coordinates.
// The returned array is in canonical order regardless of the input order.
export function slicePoints(points, options) {
  const canonical = canonicalize(points);
  const frame = resolveFrame(options);
  const thickness = finiteNumber(options.thickness ?? 0, 'thickness');
  if (thickness < 0) throw new RangeError('thickness must be non-negative');
  const boundaryRule = options.boundaryRule ?? 'closed';

  const records = [];
  for (const point of canonical) {
    const d = signedDistance(point, frame);
    if (!isInsideSlab(d, thickness / 2, boundaryRule)) continue;
    const relative = sub([point.x, point.y, point.z], frame.origin);
    records.push({
      cid: point.canonicalId,
      row: point.row,
      x: point.x,
      y: point.y,
      z: point.z,
      r: point.r,
      g: point.g,
      b: point.b,
      u: dot(relative, frame.u),
      v: dot(relative, frame.v),
      depth: d,
    });
  }
  return {
    frame,
    thickness,
    boundaryRule,
    count: records.length,
    records,
  };
}

function resolveFrame(options) {
  const origin = toVector3(options.planeOrigin ?? [0, 0, 0], 'planeOrigin');
  const normal = normalize(toVector3(options.planeNormal ?? [0, 0, 1], 'planeNormal'));
  const frame = planeFrame(origin, normal, options.planeHint);
  if (options.planeOffset) {
    const offset = finiteNumber(options.planeOffset, 'planeOffset');
    frame.origin = add(frame.origin, scale(normal, offset));
  }
  return frame;
}

// Rasterize slice records into a grid of square cells. Cell (0,0) starts at
// bounds.origin; binning uses floor(), so every cell is a half-open interval
// [origin + k*size, origin + (k+1)*size) and point membership is reviewable.
export function buildSliceGrid(records, options) {
  const cellSize = finiteNumber(options.cellSize ?? 1, 'cellSize');
  if (cellSize <= 0) throw new RangeError('cellSize must be positive');

  if (records.length === 0) {
    const origin = options.bounds?.origin ? toVector2(options.bounds.origin, 'bounds.origin') : [0, 0];
    const size = options.bounds?.size ? toVector2(options.bounds.size, 'bounds.size') : [0, 0];
    return {
      cellSize,
      columns: Math.max(1, Math.ceil(size[0] / cellSize)),
      rows: Math.max(1, Math.ceil(size[1] / cellSize)),
      origin,
      cells: [],
      mode: options.mode ?? 'nearest',
    };
  }

  const bounds = options.bounds ?? computeBounds(records);
  const origin = toVector2(bounds.origin, 'bounds.origin');
  const rawSize = toVector2(bounds.size, 'bounds.size');
  if (rawSize[0] < 0 || rawSize[1] < 0) throw new RangeError('bounds.size components must be non-negative');

  // Derive dimensions from the actual bin indices so a point on the far edge
  // is never clipped; zero span still yields one cell. Explicit bounds keep
  // their declared size, which is the reviewable clipping rectangle.
  const autoSized = options.bounds === undefined || options.bounds === null;
  let columns;
  let rowCount;
  if (autoSized) {
    const maxColumn = Math.max(...records.map((record) =>
      Math.floor((record.u - origin[0]) / cellSize)));
    const maxRow = Math.max(...records.map((record) =>
      Math.floor((record.v - origin[1]) / cellSize)));
    columns = Math.max(1, maxColumn + 1);
    rowCount = Math.max(1, maxRow + 1);
  } else {
    columns = Math.max(1, Math.ceil(rawSize[0] / cellSize));
    rowCount = Math.max(1, Math.ceil(rawSize[1] / cellSize));
  }
  const cellsByKey = new Map();

  for (const record of records) {
    const column = Math.floor((record.u - origin[0]) / cellSize);
    const row = Math.floor((record.v - origin[1]) / cellSize);
    if (column < 0 || column >= columns || row < 0 || row >= rowCount) continue;
    const key = `${column},${row}`;
    let cell = cellsByKey.get(key);
    if (cell === undefined) {
      cell = { column, row, cids: [], members: [] };
      cellsByKey.set(key, cell);
    }
    cell.cids.push(record.cid);
    cell.members.push(record);
  }

  const mode = options.mode === 'accumulate' ? 'accumulate' : 'nearest';
  const cells = [...cellsByKey.values()]
    .sort((a, b) => a.row - b.row || a.column - b.column)
    .map((cell) => finalizeCell(cell, mode));

  return { cellSize, columns, rows: rowCount, origin, cells, mode };
}

function finalizeCell(cell, mode) {
  const base = {
    column: cell.column,
    row: cell.row,
    cids: cell.cids,
    count: cell.members.length,
  };
  if (mode === 'nearest') {
    // Nearest = smallest |depth|. Ties resolve to the lowest canonical id,
    // so duplicates never make the picked point depend on input order.
    const nearest = cell.members.reduce((best, record) => {
      if (best === null
        || Math.abs(record.depth) < Math.abs(best.depth)
        || (Math.abs(record.depth) === Math.abs(best.depth) && record.cid < best.cid)) {
        return record;
      }
      return best;
    }, null);
    return {
      ...base,
      r: nearest.r,
      g: nearest.g,
      b: nearest.b,
      depth: nearest.depth,
      cid: nearest.cid,
    };
  }
  const mean = meanColor(cell.members);
  const depths = cell.members.map((record) => record.depth);
  return {
    ...base,
    r: mean.r,
    g: mean.g,
    b: mean.b,
    depth: depths.reduce((sum, value) => sum + value, 0) / depths.length,
    depthMin: Math.min(...depths),
    depthMax: Math.max(...depths),
  };
}

export function meanColor(members) {
  const total = members.reduce((acc, record) => {
    acc.r += record.r;
    acc.g += record.g;
    acc.b += record.b;
    return acc;
  }, { r: 0, g: 0, b: 0 });
  return {
    r: Math.round(total.r / members.length),
    g: Math.round(total.g / members.length),
    b: Math.round(total.b / members.length),
  };
}

export function computeBounds(records) {
  const minU = Math.min(...records.map((record) => record.u));
  const maxU = Math.max(...records.map((record) => record.u));
  const minV = Math.min(...records.map((record) => record.v));
  const maxV = Math.max(...records.map((record) => record.v));
  // Floor the origin so rounding can never exceed the true minimum and push
  // an extreme point into a negative (dropped) bin. Grid dimensions are
  // derived from bin indices elsewhere; size here is informational.
  const origin = [floor6(minU), floor6(minV)];
  return {
    origin,
    size: [round3(maxU - origin[0]), round3(maxV - origin[1])],
  };
}

function floor6(value) {
  return Math.floor(value * 1e6) / 1e6;
}

function toVector2(value, name) {
  if (!Array.isArray(value) || value.length !== 2) {
    throw new TypeError(`${name} must be a [u, v] array`);
  }
  return value.map((component, index) => finiteNumber(component, `${name}[${index}]`));
}

// Convenience: the full pipeline plus a deterministic grid for export/reports.
export function computeSlice(points, options) {
  const selection = slicePoints(points, options);
  const bounds = options.bounds
    ?? (selection.records.length ? computeBounds(selection.records) : null);
  const grid = buildSliceGrid(selection.records, {
    cellSize: options.cellSize ?? 1,
    mode: options.mode ?? 'nearest',
    bounds: bounds ?? undefined,
  });
  return { ...selection, grid, bounds };
}

// Re-exported for importers and the demo.
export { normalize };
