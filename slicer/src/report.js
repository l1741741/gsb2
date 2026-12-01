// Deterministic reports, hit (reverse-lookup) tables and raster exports.

// 32-bit FNV-1a over UTF-8 bytes. The hashed payload contains no row indices
// and no array that depends on input ordering, so identical data in any input
// permutation produces the same hash.
export function stableHash(value) {
  const text = canonicalJson(value);
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

// JSON.stringify with object keys sorted recursively: structural equality,
// not insertion order, decides the output.
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

function round6(value) {
  if (!Number.isFinite(value)) return value;
  return Math.round(value * 1e6) / 1e6;
}

function vector6(vector) {
  return vector.map((component) => round6(component));
}

// Build the reviewable report. Everything that defines the picture — plane,
// thickness, boundary rule, grid geometry, cell contents — is included.
// The source file name is metadata only: it stays outside the hashed payload
// so renaming or re-ordering an identical dataset cannot change the hash.
export function buildSliceReport({ selection, grid, mode, sourceName, maxCount }) {
  const { frame, thickness, boundaryRule, records } = selection;
  const cellSummary = grid.cells.map((cell) => {
    const summary = {
      column: cell.column,
      row: cell.row,
      cids: [...cell.cids].sort((a, b) => a - b),
      count: cell.count,
      r: cell.r,
      g: cell.g,
      b: cell.b,
      depth: round6(cell.depth),
    };
    if (mode === 'nearest') {
      summary.cid = cell.cid;
    } else {
      summary.depthMin = round6(cell.depthMin);
      summary.depthMax = round6(cell.depthMax);
    }
    return summary;
  });

  const body = {
    schema: 'point-slice-report/v1',
    mode,
    boundaryRule,
    plane: {
      origin: vector6(frame.origin),
      normal: vector6(frame.normal),
      u: vector6(frame.u),
      v: vector6(frame.v),
    },
    thickness,
    depthRange: records.length
      ? {
          min: round6(Math.min(...records.map((record) => record.depth))),
          max: round6(Math.max(...records.map((record) => record.depth))),
        }
      : { min: null, max: null },
    pointCount: records.length,
    grid: {
      cellSize: grid.cellSize,
      columns: grid.columns,
      rows: grid.rows,
      origin: vector6(grid.origin),
      occupiedCells: grid.cells.length,
      maxCountPerCell: maxCount ?? Math.max(0, ...grid.cells.map((cell) => cell.count)),
    },
    cells: cellSummary,
  };
  return { ...body, source: sourceName ?? null, contentHash: stableHash(body) };
}

// One CSV row per source point that landed in the queried cell. Row numbers
// are 0-based positions in the *imported* file, so the restorer can open the
// original dataset and find the exact scan points behind a pixel.
export function hitRows(records, cids) {
  const wanted = new Set(cids);
  return records
    .filter((record) => wanted.has(record.cid))
    .sort((a, b) => a.cid - b.cid)
    .map((record) => ({
      cid: record.cid,
      row: record.row,
      x: record.x,
      y: record.y,
      z: record.z,
      r: record.r,
      g: record.g,
      b: record.b,
      u: round6(record.u),
      v: round6(record.v),
      depth: round6(record.depth),
    }));
}

export function toHitCsv(rows) {
  const header = 'cid,source_row,x,y,z,r,g,b,u,v,depth';
  const lines = rows.map((row) => [
    row.cid,
    row.row,
    row.x,
    row.y,
    row.z,
    row.r,
    row.g,
    row.b,
    row.u,
    row.v,
    row.depth,
  ].join(','));
  return [header, ...lines].join('\n');
}

// Binary PPM (P6): a dependency-free raster export readable in any image tool.
// Every cell is written explicitly; empty cells take the background color
// rather than black, so data-free regions stay distinguishable.
export function toPpm(grid, options = {}) {
  const pixelsPerCell = options.pixelsPerCell ?? 4;
  const background = options.background ?? [255, 255, 255];
  const width = Math.max(1, grid.columns * pixelsPerCell);
  const height = Math.max(1, grid.rows * pixelsPerCell);

  const pixels = new Uint8Array(width * height * 3);
  for (let index = 0; index < width * height; index += 1) {
    pixels[index * 3] = background[0];
    pixels[index * 3 + 1] = background[1];
    pixels[index * 3 + 2] = background[2];
  }

  const maxCount = Math.max(1, ...grid.cells.map((cell) => cell.count));
  for (const cell of grid.cells) {
    const factor = grid.mode === 'accumulate'
      ? 0.35 + 0.65 * Math.min(1, cell.count / maxCount)
      : 1;
    const color = [
      Math.round(background[0] + (cell.r - background[0]) * factor),
      Math.round(background[1] + (cell.g - background[1]) * factor),
      Math.round(background[2] + (cell.b - background[2]) * factor),
    ];
    for (let dy = 0; dy < pixelsPerCell; dy += 1) {
      for (let dx = 0; dx < pixelsPerCell; dx += 1) {
        const x = cell.column * pixelsPerCell + dx;
        const y = cell.row * pixelsPerCell + dy;
        const offset = (y * width + x) * 3;
        pixels[offset] = color[0];
        pixels[offset + 1] = color[1];
        pixels[offset + 2] = color[2];
      }
    }
  }

  const header = new TextEncoder().encode(`P6\n${width} ${height}\n255\n`);
  const output = new Uint8Array(header.length + pixels.length);
  output.set(header, 0);
  output.set(pixels, header.length);
  return output;
}
