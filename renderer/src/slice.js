// Slice selection: which points fall inside the slab, and how they are binned
// into raster cells.
//
// Key policy decisions, made explicit here so the report can state them:
//
// 1. Distance test. A point is inside when |d| <= halfThickness, where
//    d = (p - origin) . normal and halfThickness = thickness / 2. This is a
//    closed interval: points exactly on the boundary are INCLUDED. The
//    comparison is done on a value rounded to 1e-9 mm (see `insideDistance`)
//    so that finite-precision cancellation cannot make the result depend on
//    the input order.
//
// 2. Bin identity comes from integer cell indices, never from floating-point
//    sums. Two points share a cell iff floor((u - minU) / cellSize) and the
//    same for v are equal. The raster extent is computed from the world
//    bounding box projected into the plane basis, which is independent of
//    point order.
//
// 3. "Nearest" mode picks the point with the smallest |d|. Ties (equal |d|,
//    which the synthetic fixture deliberately contains) are broken by the
//    canonical point id, then by the content key, never by input order. The
//    report lists the winner and the number of points sharing its depth.
//
// 4. "Count" mode adds the accumulated colour in each cell. To stay
//    invariant under permutation, the sum is computed as an integer sum of
//    channels, in a fixed order; floating point addition of per-point colours
//    would not be associative and could differ after reordering.

import { planeBasis, planeCoordinates, planeBounds } from './geometry.js';

export const MAX_RASTER = 4096;

export const DISPLAY_MODES = Object.freeze(['nearest', 'count']);
export const BOUNDARY_MODES = Object.freeze(['inclusive', 'exclusive']);

export function validateSliceOptions(options) {
  const { thickness, cellSize } = options;
  if (typeof thickness !== 'number' || !Number.isFinite(thickness) || thickness <= 0) {
    throw new RangeError('slice thickness must be a positive finite number (mm)');
  }
  if (typeof cellSize !== 'number' || !Number.isFinite(cellSize) || cellSize <= 0) {
    throw new RangeError('cell size must be a positive finite number (mm)');
  }
  const display = options.display ?? 'nearest';
  if (!DISPLAY_MODES.includes(display)) {
    throw new TypeError(`display must be one of: ${DISPLAY_MODES.join(', ')}`);
  }
  const boundary = options.boundary ?? 'inclusive';
  if (!BOUNDARY_MODES.includes(boundary)) {
    throw new TypeError(`boundary must be one of: ${BOUNDARY_MODES.join(', ')}`);
  }
  const withEmpty = options.withEmpty ?? 'gap';
  if (!['gap', 'marker'].includes(withEmpty)) {
    throw new TypeError('withEmpty must be "gap" or "marker"');
  }
  return { thickness, cellSize, display, boundary, withEmpty };
}

/**
 * The signed-distance test, expressed canonically.
 *
 * Inclusive:  |d| <= t/2
 * Exclusive:  |d| <  t/2
 *
 * Floating-point cancellation makes the raw test order-dependent in the
 * last bit. To keep it reproducible, the slab test is performed on a value
 * rounded to 1e-9 mm before comparison. That is far below any real scanner
 * resolution, but well above accumulated rounding error.
 */
export function insideDistance(value, halfThickness, boundary) {
  const rounded = Math.round(value * 1e9) / 1e9;
  const abs = Math.abs(rounded);
  if (boundary === 'exclusive') return abs < halfThickness;
  return abs <= halfThickness;
}

function cellIndex(value, minValue, cellSize) {
  return Math.floor((value - minValue) / cellSize);
}

/**
 * Project the world bounding box into plane coordinates to get a raster
 * extent that does not depend on the point order.
 */
function rasterExtent(points, plane, basis) {
  const bounds = planeBounds(points, plane, basis);
  // Anchored on the world box (not the slab contents). Using a min corner
  // rather than a rounded origin means a point that is exactly on a cell
  // boundary has one fixed, reproducible side it lands on.
  return {
    minU: bounds.minU,
    maxU: bounds.maxU,
    minV: bounds.minV,
    maxV: bounds.maxV,
  };
}

function clampGrid(width, height, cellSize, extent) {
  if (width > MAX_RASTER || height > MAX_RASTER) {
    // The slice grid is capped; the report records the cap. Both dimensions
    // are recomputed with one scaled cell size so that every point in the slab
    // still lands inside the raster (no points are silently dropped).
    const factor = Math.max(width, height) / MAX_RASTER;
    const grownCell = cellSize * factor;
    const gridWidth = Math.max(1, Math.min(MAX_RASTER, Math.floor((extent.maxU - extent.minU) / grownCell) + 1));
    const gridHeight = Math.max(1, Math.min(MAX_RASTER, Math.floor((extent.maxV - extent.minV) / grownCell) + 1));
    return { gridWidth, gridHeight, cellSize: grownCell, clamped: true };
  }
  return { gridWidth: width, gridHeight: height, cellSize, clamped: false };
}

function compareByDepth(a, b) {
  if (a.absD !== b.absD) return a.absD - b.absD;
  if (a.point.id !== b.point.id) return a.point.id < b.point.id ? -1 : 1;
  const ka = `${a.point.x}|${a.point.y}|${a.point.z}|${a.point.r}|${a.point.g}|${a.point.b}`;
  const kb = `${b.point.x}|${b.point.y}|${b.point.z}|${b.point.r}|${b.point.g}|${b.point.b}`;
  return ka < kb ? -1 : ka > kb ? 1 : 0;
}

/**
 * Select the points inside the slab and bin them.
 *
 * Returns a plain structure suitable for both rasterisation and reporting:
 * {
 *   plane, basis, halfThickness, cellSize,
 *   extent { minU, maxU, minV, maxV },
 *   gridWidth, gridHeight, clamped,
 *   inside: [{ point, u, v, d, cellU, cellV }] sorted canonically by id,
 *   cells: [{ cellU, cellV, count, nearest, nearestCount, sumR, sumG, sumB }]
 * }
 * `inside` is ordered by canonical id so downstream summaries are order free.
 */
export function slicePoints(points, plane, options) {
  const { thickness, cellSize, boundary, display } = validateSliceOptions(options);
  const halfThickness = thickness / 2;
  const basis = planeBasis(plane.normal);
  const extent = rasterExtent(points, plane, basis);

  let widthRaw = Math.floor((extent.maxU - extent.minU) / cellSize) + 1;
  let heightRaw = Math.floor((extent.maxV - extent.minV) / cellSize) + 1;
  if (!Number.isFinite(widthRaw) || !Number.isFinite(heightRaw)) {
    throw new RangeError('raster extent is not finite; check plane and cell size');
  }
  widthRaw = Math.max(1, widthRaw);
  heightRaw = Math.max(1, heightRaw);
  const clampedGrid = clampGrid(widthRaw, heightRaw, cellSize, extent);

  const inside = [];
  let droppedFromRaster = 0;
  for (const point of points) {
    const { u, v, d } = planeCoordinates(point, plane, basis);
    if (!insideDistance(d, halfThickness, boundary)) continue;
    const cellU = cellIndex(u, extent.minU, clampedGrid.cellSize);
    const cellV = cellIndex(v, extent.minV, clampedGrid.cellSize);
    if (cellU < 0 || cellV < 0 || cellU >= clampedGrid.gridWidth || cellV >= clampedGrid.gridHeight) {
      // Guard against floating-point spill at the extreme edge. Counted and
      // reported; a non-zero value indicates a problem rather than a policy.
      droppedFromRaster += 1;
      continue;
    }
    inside.push({
      point,
      u,
      v,
      d,
      absD: Math.abs(d),
      cellU,
      cellV,
    });
  }

  inside.sort((a, b) => {
    if (a.point.id !== b.point.id) return a.point.id < b.point.id ? -1 : 1;
    return 0;
  });

  const cells = new Map();
  for (const entry of inside) {
    const key = `${entry.cellU},${entry.cellV}`;
    let cell = cells.get(key);
    if (!cell) {
      cell = {
        cellU: entry.cellU,
        cellV: entry.cellV,
        count: 0,
        nearest: null,
        nearestCount: 0,
        sumR: 0,
        sumG: 0,
        sumB: 0,
      };
      cells.set(key, cell);
    }
    cell.count += 1;
    cell.sumR += entry.point.r;
    cell.sumG += entry.point.g;
    cell.sumB += entry.point.b;
    if (cell.nearest === null || compareByDepth(entry, cell.nearest) < 0) {
      cell.nearest = entry;
    }
  }

  // Number of points sharing the winning point's depth, per cell. Computed in
  // one pass over the cell's own entries.
  const entriesByCell = new Map();
  for (const entry of inside) {
    const key = `${entry.cellU},${entry.cellV}`;
    let list = entriesByCell.get(key);
    if (!list) {
      list = [];
      entriesByCell.set(key, list);
    }
    list.push(entry);
  }
  for (const [key, cell] of cells) {
    let tied = 0;
    for (const entry of entriesByCell.get(key)) {
      if (entry.absD === cell.nearest.absD) tied += 1;
    }
    cell.nearestCount = tied;
  }

  const cellList = [...cells.values()].sort((a, b) => {
    if (a.cellV !== b.cellV) return a.cellV - b.cellV;
    return a.cellU - b.cellU;
  });

  const counts = {
    inside: inside.length,
    cells: cellList.length,
    total: points.length,
    droppedFromRaster,
  };

  return {
    plane: { origin: { ...plane.origin }, normal: { ...plane.normal } },
    basis,
    display,
    boundary,
    thickness,
    halfThickness,
    cellSize: clampedGrid.cellSize,
    requestedCellSize: cellSize,
    extent,
    gridWidth: clampedGrid.gridWidth,
    gridHeight: clampedGrid.gridHeight,
    clamped: clampedGrid.clamped,
    inside,
    cells: cellList,
    counts,
  };
}

/**
 * The exact boundary cross-check. `inclusive` and `exclusive` differ only in
 * whether a point with |d| === t/2 is inside. This returns the ids of points
 * whose |d| equals the half-thickness (within the rounding used by the test),
 * so the viewer can display the "on the boundary" set and the report can list
 * every one of them. When the set is empty the two modes are identical.
 */
export function boundaryPoints(points, plane, options) {
  const { thickness } = validateSliceOptions(options);
  const halfThickness = thickness / 2;
  const basis = planeBasis(plane.normal);
  const result = [];
  for (const point of points) {
    const { d } = planeCoordinates(point, plane, basis);
    const rounded = Math.round(Math.abs(d) * 1e9) / 1e9;
    if (rounded === halfThickness) result.push({ id: point.id, d });
  }
  result.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return result;
}
