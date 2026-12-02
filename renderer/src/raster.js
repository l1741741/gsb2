// Rasterise a slice into an RGBA image and keep the cell -> source-point
// provenance so output pixels can be inverted back to source points.
//
// Pixel convention:
//   - A cell is one pixel. Row 0 is the highest v; column 0 is the lowest u.
//     (Image coordinates grow downwards, plane v grows upwards, so rows are
//     flipped once, deterministically.)
//   - A cell with no points is EMPTY. Empty pixels are either fully
//     transparent (withEmpty: 'gap') or a pale, clearly non-black two-tone
//     checker (withEmpty: 'marker'). They are never black. The inverse lookup
//     reports them as kind: 'empty', so an exporter or a consumer cannot
//     confuse "no data" with "very dark data".
//   - Nearest mode: colour = the nearest point's channel values, alpha 255.
//   - Count mode: colour = per-channel integer sum of all points in the cell,
//     clamped to 255, alpha 255. High overlap therefore accumulates.
//
// All arithmetic is integer so the pixel buffer is permutation invariant.

import { slicePoints } from './slice.js';

export function buildRaster(slice, { withEmpty = 'gap', scale = 1, selection = null } = {}) {
  if (!['gap', 'marker'].includes(withEmpty)) {
    throw new TypeError('withEmpty must be "gap" or "marker"');
  }
  if (!Number.isInteger(scale) || scale < 1 || scale > 8) {
    throw new RangeError('scale must be an integer between 1 and 8');
  }
  const { gridWidth, gridHeight, display } = slice;
  if (!gridWidth || !gridHeight) throw new RangeError('slice has no raster grid');

  const width = gridWidth * scale;
  const height = gridHeight * scale;
  const data = new Uint8ClampedArray(width * height * 4);

  const cellsByKey = new Map();
  for (const cell of slice.cells) cellsByKey.set(`${cell.cellU},${cell.cellV}`, cell);

  // Optional highlight of one source point, used by the demo's reverse lookup.
  // It is deliberately a separate overlay so the canonical pixel buffer used
  // for export is unaffected by interaction state.
  const highlight = selection === null
    ? null
    : { cellU: selection.cellU, cellV: selection.cellV };

  for (let row = 0; row < height; row += 1) {
    // Image row 0 corresponds to the highest cellV.
    const cellV = gridHeight - 1 - Math.floor(row / scale);
    for (let col = 0; col < width; col += 1) {
      const cellU = Math.floor(col / scale);
      const cell = cellsByKey.get(`${cellU},${cellV}`);
      const offset = (row * width + col) * 4;
      if (!cell) {
        if (withEmpty === 'marker') {
          // Two-tone checker, deliberately pale and never black.
          const light = (Math.floor(col / scale) + Math.floor(row / scale)) % 2 === 0;
          data[offset] = light ? 74 : 58;
          data[offset + 1] = light ? 82 : 66;
          data[offset + 2] = light ? 90 : 74;
          data[offset + 3] = 255;
        } else {
          data[offset] = 0;
          data[offset + 1] = 0;
          data[offset + 2] = 0;
          data[offset + 3] = 0;
        }
        continue;
      }
      if (highlight !== null && cell.cellU === highlight.cellU && cell.cellV === highlight.cellV) {
        // Highlight ring: a bright magenta border around the selected cell,
        // leaving the centre readable underneath.
        const innerCol = col % scale;
        const innerRow = row % scale;
        if (innerCol === 0 || innerRow === 0) {
          data[offset] = 255;
          data[offset + 1] = 93;
          data[offset + 2] = 122;
          data[offset + 3] = 255;
          continue;
        }
      }
      if (display === 'nearest') {
        // Deliberately unclamped and untinted: the pixel is the nearest point's
        // own colour, which is what makes "this pixel came from that point"
        // meaningful. A cell where several points tie for nearest keeps the
        // canonical winner; the tie count is in the cell table.
        const point = cell.nearest.point;
        data[offset] = point.r;
        data[offset + 1] = point.g;
        data[offset + 2] = point.b;
      } else {
        // Accumulated channel sums, clamped per channel. A visible overflow
        // indicator is reported in the cell table rather than encoded here.
        data[offset] = Math.min(255, cell.sumR);
        data[offset + 1] = Math.min(255, cell.sumG);
        data[offset + 2] = Math.min(255, cell.sumB);
      }
      data[offset + 3] = 255;
    }
  }

  // Provenance table keyed by pixel (at scale 1 coordinates).
  const cellTable = slice.cells.map((cell) => ({
    cellU: cell.cellU,
    cellV: cell.cellV,
    row: gridHeight - 1 - cell.cellV,
    col: cell.cellU,
    count: cell.count,
    nearestId: cell.nearest.point.id,
    nearestCount: cell.nearestCount,
    nearestDepth: cell.nearest.d,
    sumR: cell.sumR,
    sumG: cell.sumG,
    sumB: cell.sumB,
    r: display === 'nearest' ? cell.nearest.point.r : Math.min(255, cell.sumR),
    g: display === 'nearest' ? cell.nearest.point.g : Math.min(255, cell.sumG),
    b: display === 'nearest' ? cell.nearest.point.b : Math.min(255, cell.sumB),
    saturated: display === 'count' && (cell.sumR > 255 || cell.sumG > 255 || cell.sumB > 255),
    // Sums that overflow 255 in nearest mode are irrelevant, but the raw
    // sums are recorded so the count-mode image can be reconstructed exactly.
    uMin: slice.extent.minU + cell.cellU * slice.cellSize,
    vMin: slice.extent.minV + cell.cellV * slice.cellSize,
    uMax: slice.extent.minU + (cell.cellU + 1) * slice.cellSize,
    vMax: slice.extent.minV + (cell.cellV + 1) * slice.cellSize,
    pointIds: slice.inside
      .filter((entry) => entry.cellU === cell.cellU && entry.cellV === cell.cellV)
      .map((entry) => entry.point.id),
  }));

  const cellLookup = new Map();
  for (const cell of cellTable) cellLookup.set(`${cell.cellU},${cell.cellV}`, cell);

  // Inverse lookup: from a source point id to the cell it landed in.
  const pointToCell = new Map();
  for (const cell of cellTable) {
    for (const id of cell.pointIds) pointToCell.set(id, cell);
  }

  function cellFromPointId(id) {
    const cell = pointToCell.get(id);
    if (!cell) return null;
    return {
      cellU: cell.cellU,
      cellV: cell.cellV,
      row: cell.row,
      col: cell.col,
      uMin: cell.uMin,
      uMax: cell.uMax,
      vMin: cell.vMin,
      vMax: cell.vMax,
    };
  }

  function pixelToCell(px, py) {
    if (!Number.isInteger(px) || !Number.isInteger(py)) return { kind: 'outside' };
    if (px < 0 || py < 0 || px >= width || py >= height) return { kind: 'outside' };
    const cellU = Math.floor(px / scale);
    const row = Math.floor(py / scale);
    const cellV = gridHeight - 1 - row;
    const cell = cellLookup.get(`${cellU},${cellV}`);
    const pixel = {
      x: px,
      y: py,
      r: data[(py * width + px) * 4],
      g: data[(py * width + px) * 4 + 1],
      b: data[(py * width + px) * 4 + 2],
      a: data[(py * width + px) * 4 + 3],
    };
    if (!cell) return { kind: 'empty', cellU, cellV, pixel };
    return {
      kind: 'data',
      cellU,
      cellV,
      pixel,
      count: cell.count,
      nearestId: cell.nearestId,
      nearestCount: cell.nearestCount,
      nearestDepth: cell.nearestDepth,
      uMin: cell.uMin,
      uMax: cell.uMax,
      vMin: cell.vMin,
      vMax: cell.vMax,
      points: cell.pointIds,
    };
  }

  return {
    width,
    height,
    scale,
    data,
    cellTable,
    pixelToCell,
    cellFromPointId,
    pointToCell,
    cellBounds: (cellU, cellV) => ({ row: gridHeight - 1 - cellV, col: cellU }),
    withEmpty,
    display,
    emptyPixels: slice.gridWidth * slice.gridHeight - cellTable.length,
  };
}

/** Convenience: slice and rasterise in one call. */
export function sliceAndRaster(points, plane, options, rasterOptions = {}) {
  const slice = slicePoints(points, plane, options);
  const raster = buildRaster(slice, rasterOptions);
  return { slice, raster };
}
