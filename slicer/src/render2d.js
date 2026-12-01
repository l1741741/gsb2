// Canvas 2D rasterizer for sliced grids. Only occupied cells are painted, so
// regions with no data keep the background color and can never render black.

// Accumulation alpha: 1 sample -> 0.35, saturating toward 1.0 at maxCount.
export function accumulationAlpha(count, maxCount) {
  if (!Number.isFinite(maxCount) || maxCount <= 0) return 1;
  const ratio = Math.min(1, count / maxCount);
  return Math.round((0.35 + 0.65 * ratio) * 1000) / 1000;
}

export function gridCanvasSize(grid, pixelsPerCell) {
  if (!Number.isFinite(pixelsPerCell) || pixelsPerCell <= 0) {
    throw new RangeError('pixelsPerCell must be positive');
  }
  return {
    width: Math.max(1, grid.columns * pixelsPerCell),
    height: Math.max(1, grid.rows * pixelsPerCell),
  };
}

// Paint a grid onto a Canvas 2D context. Returns the list of fill operations
// (one per occupied cell) so the contract is testable with a recording context.
export function renderGrid(context, grid, options = {}) {
  if (!context || typeof context.fillRect !== 'function') {
    throw new TypeError('a Canvas 2D rendering context is required');
  }
  const pixelsPerCell = options.pixelsPerCell ?? 4;
  const background = options.background ?? '#ffffff';
  const { width, height } = gridCanvasSize(grid, pixelsPerCell);

  context.fillStyle = background;
  context.fillRect(0, 0, width, height);

  const maxCount = grid.cells.reduce((max, cell) => Math.max(max, cell.count), 0);
  const operations = [];
  for (const cell of grid.cells) {
    const alpha = grid.mode === 'accumulate'
      ? accumulationAlpha(cell.count, Math.max(1, maxCount))
      : 1;
    const style = `rgb(${cell.r}, ${cell.g}, ${cell.b})`;
    context.fillStyle = style;
    context.globalAlpha = alpha;
    context.fillRect(
      cell.column * pixelsPerCell,
      cell.row * pixelsPerCell,
      pixelsPerCell,
      pixelsPerCell,
    );
    operations.push({
      column: cell.column,
      row: cell.row,
      style,
      alpha,
    });
  }
  context.globalAlpha = 1;
  return operations;
}

// Inverse mapping: canvas pixel -> grid cell -> occupied cell (or null).
export function cellAtPixel(grid, pixelsPerCell, pixelX, pixelY) {
  const column = Math.floor(pixelX / pixelsPerCell);
  const row = Math.floor(pixelY / pixelsPerCell);
  if (column < 0 || column >= grid.columns || row < 0 || row >= grid.rows) return null;
  return grid.cells.find((cell) => cell.column === column && cell.row === row) ?? null;
}

// Inverse mapping: slice-plane coordinate (u, v) -> grid cell (or null).
export function cellAtPlanePoint(grid, u, v) {
  const column = Math.floor((u - grid.origin[0]) / grid.cellSize);
  const row = Math.floor((v - grid.origin[1]) / grid.cellSize);
  if (column < 0 || column >= grid.columns || row < 0 || row >= grid.rows) return null;
  return grid.cells.find((cell) => cell.column === column && cell.row === row) ?? null;
}
