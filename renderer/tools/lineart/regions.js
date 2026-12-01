// Maintainable protection / ignore regions, parsed from a small JSON file.
//
// Region coordinates are source-image pixels (not crop-relative and not output
// pixels) so the same file stays valid when the target atlas size changes. The
// manifest and report echo that coordinate space next to every region.

const SHAPES = new Set(['rect', 'ellipse', 'polygon']);
const TYPES = new Set(['protect', 'ignore']);

function finite(value, name) {
  if (!Number.isFinite(value)) throw new TypeError(`${name} must be a finite number`);
  return value;
}

function normalizeRect(region, index) {
  const { x, y, width, height } = region;
  finite(x, `regions[${index}].x`);
  finite(y, `regions[${index}].y`);
  finite(width, `regions[${index}].width`);
  finite(height, `regions[${index}].height`);
  if (width <= 0 || height <= 0) throw new RangeError(`regions[${index}] must have a positive size`);
  return { x, y, width, height };
}

function normalizeEllipse(region, index) {
  const { cx, cy, rx, ry } = region;
  finite(cx, `regions[${index}].cx`);
  finite(cy, `regions[${index}].cy`);
  finite(rx, `regions[${index}].rx`);
  finite(ry, `regions[${index}].ry`);
  if (rx <= 0 || ry <= 0) throw new RangeError(`regions[${index}] must have positive radii`);
  return { cx, cy, rx, ry };
}

function normalizePolygon(region, index) {
  if (!Array.isArray(region.points) || region.points.length < 3) {
    throw new TypeError(`regions[${index}].points must hold at least three [x, y] pairs`);
  }
  const points = region.points.map((point, pointIndex) => {
    if (!Array.isArray(point) || point.length !== 2) {
      throw new TypeError(`regions[${index}].points[${pointIndex}] must be an [x, y] pair`);
    }
    return [finite(point[0], 'x'), finite(point[1], 'y')];
  });
  return { points };
}

function boundsOf(shape, geometry) {
  if (shape === 'rect') {
    return {
      minX: geometry.x,
      minY: geometry.y,
      maxX: geometry.x + geometry.width,
      maxY: geometry.y + geometry.height,
    };
  }
  if (shape === 'ellipse') {
    return {
      minX: geometry.cx - geometry.rx,
      minY: geometry.cy - geometry.ry,
      maxX: geometry.cx + geometry.rx,
      maxY: geometry.cy + geometry.ry,
    };
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x, y] of geometry.points) {
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }
  return { minX, minY, maxX, maxY };
}

function pointInPolygon(points, x, y) {
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i, i += 1) {
    const [xi, yi] = points[i];
    const [xj, yj] = points[j];
    const intersects = yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

export function containsPoint(region, x, y) {
  if (region.shape === 'rect') {
    const { x: rx, y: ry, width, height } = region;
    return x >= rx && x < rx + width && y >= ry && y < ry + height;
  }
  if (region.shape === 'ellipse') {
    const dx = (x - region.cx) / region.rx;
    const dy = (y - region.cy) / region.ry;
    return dx * dx + dy * dy <= 1;
  }
  return pointInPolygon(region.points, x, y);
}

export function parseRegions(config) {
  if (config === undefined || config === null) return [];
  if (typeof config !== 'object') throw new TypeError('region configuration must be an object');
  if (config.coordinateSpace !== undefined && config.coordinateSpace !== 'source') {
    throw new RangeError('regions.coordinateSpace must be "source"');
  }
  const list = config.regions ?? [];
  if (!Array.isArray(list)) throw new TypeError('regions must be an array');
  return list.map((region, index) => {
    if (!region || typeof region !== 'object') throw new TypeError(`regions[${index}] must be an object`);
    if (!TYPES.has(region.type)) throw new RangeError(`regions[${index}].type must be protect or ignore`);
    if (!SHAPES.has(region.shape)) throw new RangeError(`regions[${index}].shape must be rect, ellipse or polygon`);
    const id = region.id ?? `${region.type}-${index}`;
    if (typeof id !== 'string' || id.length === 0) throw new TypeError(`regions[${index}].id must be a non-empty string`);
    const note = region.note === undefined ? '' : String(region.note);
    let geometry;
    if (region.shape === 'rect') geometry = normalizeRect(region, index);
    else if (region.shape === 'ellipse') geometry = normalizeEllipse(region, index);
    else geometry = normalizePolygon(region, index);
    const bounds = boundsOf(region.shape, geometry);
    return {
      id,
      type: region.type,
      shape: region.shape,
      note,
      ...geometry,
      bounds,
    };
  });
}

// Builds a 0/1 mask for one region type over the crop. `crop` maps crop-local
// pixel centres back to absolute source pixels, which is the coordinate space
// every region is declared in.
export function buildRegionMask(regions, type, crop, width, height) {
  const relevant = regions.filter((region) => region.type === type);
  if (!relevant.length) return null;
  const mask = new Uint8Array(width * height);
  let any = false;
  for (let y = 0; y < height; y += 1) {
    const sourceY = crop.y + y + 0.5;
    for (let x = 0; x < width; x += 1) {
      const sourceX = crop.x + x + 0.5;
      for (const region of relevant) {
        if (sourceX < region.bounds.minX || sourceX >= region.bounds.maxX
          || sourceY < region.bounds.minY || sourceY >= region.bounds.maxY) continue;
        if (containsPoint(region, sourceX, sourceY)) {
          mask[y * width + x] = 1;
          any = true;
          break;
        }
      }
    }
  }
  return any ? mask : null;
}

export function regionsInIgnoreArea(regions, x, y) {
  return regions.some((region) => region.type === 'ignore' && containsPoint(region, x, y));
}export function summarizeRegions(regions) {
  return regions.map((region) => ({
    id: region.id,
    type: region.type,
    shape: region.shape,
    note: region.note,
    bounds: { ...region.bounds },
    ...(region.shape === 'rect' ? { x: region.x, y: region.y, width: region.width, height: region.height } : {}),
    ...(region.shape === 'ellipse' ? { cx: region.cx, cy: region.cy, rx: region.rx, ry: region.ry } : {}),
    ...(region.shape === 'polygon' ? { points: region.points.map((point) => [...point]) } : {}),
  }));
}
