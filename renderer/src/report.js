// Canonical report generation.
//
// The report is the auditable artefact: it states the plane, the basis, the
// slice policy, the cell statistics and the boundary audit, and it is built
// exclusively from order-independent facts. Sorting at every level means a
// report generated from a reordered input file is byte-identical.
//
// What is deliberately NOT in the report: the input order, an input-order
// digest, or anything else that would make two permutations differ. The
// dataset is identified by a content digest over sorted canonical records.

import { sha256 } from './hash.js';
import { slicePoints, boundaryPoints, validateSliceOptions } from './slice.js';
import { buildRaster } from './raster.js';
import { planeBasis } from './geometry.js';

function round(value, places = 6) {
  if (!Number.isFinite(value)) return null;
  const factor = 10 ** places;
  const rounded = Math.round(value * factor) / factor;
  // Avoid "-0" appearing in reports.
  return Object.is(rounded, -0) ? 0 : rounded;
}

export function stableStringify(value, indent = 0) {
  const pad = ' '.repeat(indent);
  const childPad = ' '.repeat(indent + 2);
  if (value === null || typeof value !== 'object') {
    // JSON.stringify would print null for NaN/Infinity; those should never
    // reach a report, but throwing is safer than silently losing a value.
    if (typeof value === 'number' && !Number.isFinite(value)) {
      throw new RangeError('report contains a non-finite number');
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    const items = value.map((item) => `${childPad}${stableStringify(item, indent + 2)}`);
    return `[\n${items.join(',\n')}\n${pad}]`;
  }
  const keys = Object.keys(value).sort();
  if (keys.length === 0) return '{}';
  const entries = keys.map((key) => `${childPad}${JSON.stringify(key)}: ${stableStringify(value[key], indent + 2)}`);
  return `{\n${entries.join(',\n')}\n${pad}}`;
}

/** Order-independent digest of the data set. */
export function datasetDigest(points) {
  const records = points
    .map((point) => `${point.id}\u0001${point.x}\u0001${point.y}\u0001${point.z}\u0001${point.r}\u0001${point.g}\u0001${point.b}`)
    .sort();
  return sha256(records.join('\u0002'));
}

function describeExtent(slice) {
  return {
    uMin: round(slice.extent.minU),
    uMax: round(slice.extent.maxU),
    vMin: round(slice.extent.minV),
    vMax: round(slice.extent.maxV),
    gridWidth: slice.gridWidth,
    gridHeight: slice.gridHeight,
    cellSizeMm: round(slice.cellSize),
    requestedCellSizeMm: round(slice.requestedCellSize),
    clamped: slice.clamped,
  };
}

function cellRecords(slice, raster) {
  const records = [];
  for (const cell of [...slice.cells].sort((a, b) => a.cellV - b.cellV || a.cellU - b.cellU)) {
    const provenance = raster.cellTable.find(
      (candidate) => candidate.cellU === cell.cellU && candidate.cellV === cell.cellV,
    );
    records.push({
      cell: { u: cell.cellU, v: cell.cellV, row: slice.gridHeight - 1 - cell.cellV, col: cell.cellU },
      count: cell.count,
      nearest: {
        id: cell.nearest.point.id,
        depthMm: round(cell.nearest.d),
        absDepthMm: round(cell.nearest.absD),
        tiedAtNearestDepth: cell.nearestCount,
        color: { r: cell.nearest.point.r, g: cell.nearest.point.g, b: cell.nearest.point.b },
      },
      accumulatedColor: {
        r: provenance.r,
        g: provenance.g,
        b: provenance.b,
        rawSum: { r: cell.sumR, g: cell.sumG, b: cell.sumB },
        saturated: provenance.saturated,
      },
      boundsMm: {
        uMin: round(provenance.uMin),
        uMax: round(provenance.uMax),
        vMin: round(provenance.vMin),
        vMax: round(provenance.vMax),
      },
      // Sorted ids, so this list is permutation invariant.
      pointIds: [...provenance.pointIds].sort(),
    });
  }
  return records;
}

/**
 * Build the report object. `points` must be canonical (normalised) records.
 * `datasetInfo` may carry { name, units, idSource }.
 */
export function buildReport(points, plane, options, datasetInfo = {}, rasterOptions = {}) {
  const validated = validateSliceOptions(options);
  const slice = slicePoints(points, plane, validated);
  const raster = buildRaster(slice, { withEmpty: validated.withEmpty, ...rasterOptions });
  const basis = planeBasis(plane.normal);

  const inclusive = slicePoints(points, plane, { ...validated, boundary: 'inclusive' });
  const exclusive = slicePoints(points, plane, { ...validated, boundary: 'exclusive' });
  const onBoundary = boundaryPoints(points, plane, validated);

  const report = {
    schema: 'slice-sample-report/v1',
    dataset: {
      name: datasetInfo.name ?? null,
      units: datasetInfo.units ?? null,
      pointCount: points.length,
      idSource: datasetInfo.idSource ?? 'input',
      contentDigest: datasetDigest(points),
      identityPolicy: 'content digest over sorted canonical records; input order not recorded',
    },
    plane: {
      originMm: { x: round(plane.origin.x), y: round(plane.origin.y), z: round(plane.origin.z) },
      normal: { x: round(plane.normal.x), y: round(plane.normal.y), z: round(plane.normal.z) },
      basis: {
        u: { x: round(basis.u.x), y: round(basis.u.y), z: round(basis.u.z) },
        v: { x: round(basis.v.x), y: round(basis.v.y), z: round(basis.v.z) },
        n: { x: round(basis.n.x), y: round(basis.n.y), z: round(basis.n.z) },
        referenceAxis: basis.reference,
        handedness: 'u x v = n',
      },
    },
    slice: {
      thicknessMm: round(validated.thickness),
      halfThicknessMm: round(validated.thickness / 2),
      distanceTest: validated.boundary === 'inclusive'
        ? '|signed distance| <= thickness/2 (closed interval; boundary points included)'
        : '|signed distance| < thickness/2 (open interval; boundary points excluded)',
      boundaryMode: validated.boundary,
      displayMode: validated.display,
      emptyCellMode: validated.withEmpty,
      cellRule: 'cellU = floor((u - uMin) / cellSize), cellV = floor((v - vMin) / cellSize)',
      nearestTieRule: 'smallest |depth|, then canonical point id, then content key; never input order',
      accumulationRule: 'integer channel sums over the cell, clamped to 255; per-cell raw sums recorded',
      rasterExtentRule: 'derived from the world bounding box projected into the plane basis, not from the sliced points',
      rasterCapRule: 'the grid is capped at 4096 cells per axis by scaling the cell size uniformly; all slab points remain in the raster',
      raster: describeExtent(slice),
    },
    statistics: {
      totalPoints: points.length,
      insidePoints: slice.counts.inside,
      occupiedCells: slice.counts.cells,
      emptyCells: raster.emptyPixels,
      rasterPixels: raster.width * raster.height,
      maxCellCount: slice.cells.reduce((max, cell) => Math.max(max, cell.count), 0),
      saturatedCells: raster.cellTable.filter((cell) => cell.saturated).length,
      // Points inside the slab that could not be placed in the raster. This
      // should be 0; a non-zero value means the cell mapping is broken rather
      // than that a point was deliberately excluded.
      droppedFromRaster: slice.counts.droppedFromRaster ?? 0,
    },
    boundaryAudit: {
      halfThicknessMm: round(validated.thickness / 2),
      toleranceMm: 1e-9,
      pointsOnBoundary: onBoundary.map((entry) => ({
        id: entry.id,
        signedDepthMm: round(entry.d),
        absDepthMm: round(Math.abs(entry.d)),
      })),
      insideInclusive: inclusive.counts.inside,
      insideExclusive: exclusive.counts.inside,
      difference: inclusive.counts.inside - exclusive.counts.inside,
      note: onBoundary.length === 0
        ? 'No point lies exactly on the slab boundary; inclusive and exclusive policies select the same set.'
        : 'Boundary points are listed above; the inclusive policy selects them, the exclusive policy does not.',
    },
    display: {
      mode: validated.display,
      // Which channel values end up in the PNG, stated per mode.
      pixelRule: validated.display === 'nearest'
        ? 'pixel = winning (nearest) point colour, alpha 255'
        : 'pixel = clamped accumulated channel sums, alpha 255',
      nearestTieNote: 'equal |depth| in one cell: the lexicographically smallest canonical id wins; ties listed in boundaryAudit and per-cell tiedAtNearestDepth',
    },
    cells: cellRecords(slice, raster),
    provenance: {
      csvColumns: [
        'row', 'col', 'u_min_mm', 'u_max_mm', 'v_min_mm', 'v_max_mm',
        'count', 'nearest_id', 'nearest_count', 'nearest_depth_mm',
        'sum_r', 'sum_g', 'sum_b', 'point_ids',
      ],
      pixelToCell: 'row 0 = highest v; col 0 = lowest u; one cell = one pixel at scale 1',
    },
  };

  report.digests = { report: sha256(stableStringify(report)) };
  return { report, slice, raster };
}

/** Provenance CSV, one row per occupied cell. */
export function reportCsv(report) {
  const header = report.provenance.csvColumns.join(',');
  const lines = [header];
  for (const cell of report.cells) {
    const ids = cell.pointIds.join(' ');
    const escaped = ids.includes(',') || ids.includes('"') ? `"${ids.replace(/"/g, '""')}"` : ids;
    lines.push([
      cell.cell.row,
      cell.cell.col,
      cell.boundsMm.uMin,
      cell.boundsMm.uMax,
      cell.boundsMm.vMin,
      cell.boundsMm.vMax,
      cell.count,
      cell.nearest.id,
      cell.nearest.tiedAtNearestDepth,
      cell.nearest.depthMm,
      cell.accumulatedColor.rawSum.r,
      cell.accumulatedColor.rawSum.g,
      cell.accumulatedColor.rawSum.b,
      escaped,
    ].join(','));
  }
  return `${lines.join('\n')}\n`;
}
