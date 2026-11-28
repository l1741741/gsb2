/** Raster image: { width, height, data } with 4 bytes per pixel, RGBA order. */
export function createRaster(width, height) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    throw new Error(`invalid raster dimensions ${width}x${height}`);
  }
  return { width, height, data: new Uint8ClampedArray(width * height * 4) };
}

export function setPixel(raster, x, y, r, g, b, a) {
  const i = (y * raster.width + x) * 4;
  raster.data[i] = r;
  raster.data[i + 1] = g;
  raster.data[i + 2] = b;
  raster.data[i + 3] = a;
}

export function getPixel(raster, x, y) {
  const i = (y * raster.width + x) * 4;
  return [raster.data[i], raster.data[i + 1], raster.data[i + 2], raster.data[i + 3]];
}

/** Accepts {x, y, w, h}, {x, y, width, height} or [x, y, w, h]. */
export function normalizeRect(rect) {
  if (Array.isArray(rect)) {
    const [x, y, w, h] = rect;
    return { x, y, width: w, height: h };
  }
  if (rect && typeof rect === 'object') {
    const width = rect.width ?? rect.w;
    const height = rect.height ?? rect.h;
    return { x: rect.x, y: rect.y, width, height };
  }
  throw new Error(`invalid region rect: ${JSON.stringify(rect)}`);
}

/**
 * Clamps a region rect to integer pixel bounds [x0, y0, x1, x2) inside a
 * raster. Returns null when the rect does not overlap the raster at all.
 */
export function clampRectToRaster(rect, width, height) {
  const r = normalizeRect(rect);
  for (const value of [r.x, r.y, r.width, r.height]) {
    if (!Number.isFinite(value)) throw new Error(`invalid region rect: ${JSON.stringify(rect)}`);
  }
  const x0 = Math.max(0, Math.floor(r.x));
  const y0 = Math.max(0, Math.floor(r.y));
  const x1 = Math.min(width, Math.ceil(r.x + r.width));
  const y1 = Math.min(height, Math.ceil(r.y + r.height));
  if (x1 <= x0 || y1 <= y0) return null;
  return { x0, y0, x1, y1 };
}

export function rectsIntersect(a, b) {
  return a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;
}
