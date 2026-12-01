// Height-field domain model: 16-bit samples, physical plaque dimensions,
// signed height mapping, and the three distinguishable data classes the
// workbench must surface: negative heights, no-data cells, and image edges.
//
// Coordinate convention (shared by shadow, camera and raster modules):
//   grid index k = j * nx + i,  i = column (left -> right), j = row (top -> bottom)
//   world X (mm) points right along columns
//   world Y (mm) points toward the TOP of the image (row 0 is +Y)
//   world Z (mm) is relief height above the user-defined reference plane
// Sample i sits at x = (i + 0.5) * dx - W/2 with dx = W / nx.

export const DEFAULT_PARAMS = Object.freeze({
  physicalWidthMm: 120,
  physicalHeightMm: 80,
  // Full 16-bit span (raw 0..65535) mapped to this many mm at heightScale 1.
  spanMm: 8,
  // raw/65535 value mapped to z = 0 (reference plane). 0.5 = mid-scale.
  zeroNorm: 0.5,
  // Vertical exaggeration. Lateral dimensions never change.
  heightScale: 1,
  nodataEnabled: true,
  nodataRaw: 65535,
  // Light direction: unit vector toward the light, in object/world coords.
  lightAzDeg: 20, // 0 = from +X (image right), 90 = from +Y (image top)
  lightElDeg: 12, // elevation above the XY plane
  ambient: 0.42,
  shadowStrength: 1,
  shadowsEnabled: true,
  material: 'plaster',
  albedo: [226, 219, 203],
  skirt: true,
  // Camera orbit (independent of the light). el=90 is the straight front view.
  camAzDeg: -24,
  camElDeg: 52,
  zoom: 1,
  mode: 'shade', // 'shade' | 'mask' | 'category'
});

export const MATERIALS = Object.freeze({
  plaster: { label: '石膏白', albedo: [228, 221, 206], ambient: 0.42 },
  stone: { label: '青石', albedo: [152, 160, 163], ambient: 0.46 },
  bronze: { label: '青铜', albedo: [178, 130, 76], ambient: 0.34 },
  dark: { label: '炭黑', albedo: [96, 102, 110], ambient: 0.5 },
});

export const CATEGORY_COLORS = Object.freeze({
  normal: [190, 196, 205],
  negative: [64, 140, 196], // cool blue = below reference plane
  nodata: [236, 72, 153], // magenta = missing data
  edge: [245, 176, 32], // amber = image border
});

export function validateParams(p = {}) {
  const out = { ...DEFAULT_PARAMS, ...p };
  const num = (key, min, max) => {
    const v = Number(out[key]);
    if (!Number.isFinite(v)) throw new RangeError(`param ${key} must be finite`);
    out[key] = Math.min(max, Math.max(min, v));
  };
  num('physicalWidthMm', 1, 100000);
  num('physicalHeightMm', 1, 100000);
  num('spanMm', 0.01, 10000);
  num('zeroNorm', 0, 1);
  num('heightScale', 0.05, 20);
  num('nodataRaw', 0, 65535);
  num('lightAzDeg', -360, 360);
  num('lightElDeg', 0.5, 89.9);
  num('ambient', 0, 1);
  num('shadowStrength', 0, 1);
  num('camAzDeg', -360, 360);
  num('camElDeg', 2, 89.9);
  num('zoom', 0.25, 8);
  out.nodataEnabled = Boolean(out.nodataEnabled);
  out.shadowsEnabled = Boolean(out.shadowsEnabled);
  out.skirt = Boolean(out.skirt);
  if (!Array.isArray(out.albedo) || out.albedo.length !== 3) {
    out.albedo = [...DEFAULT_PARAMS.albedo];
  } else {
    out.albedo = out.albedo.map((v) => Math.max(0, Math.min(255, Math.round(Number(v) || 0))));
  }
  if (!MATERIALS[out.material]) out.material = 'custom';
  if (!['shade', 'mask', 'category'].includes(out.mode)) out.mode = 'shade';
  return out;
}

export function createField(options) {
  const {
    name = 'heightmap',
    nx,
    ny,
    raw,
    physicalWidthMm = DEFAULT_PARAMS.physicalWidthMm,
    physicalHeightMm = DEFAULT_PARAMS.physicalHeightMm,
    nodataRaw = DEFAULT_PARAMS.nodataRaw,
    nodataEnabled = true,
    source = 'generated',
  } = options;
  if (!Number.isInteger(nx) || !Number.isInteger(ny) || nx < 2 || ny < 2) {
    throw new RangeError('field dimensions must be integers >= 2');
  }
  if (!(raw instanceof Uint16Array) && !Array.isArray(raw)) {
    throw new TypeError('field raw must be a Uint16Array or number[]');
  }
  const values = raw instanceof Uint16Array ? raw : Uint16Array.from(raw);
  if (values.length !== nx * ny) {
    throw new RangeError(`raw length ${values.length} != nx*ny ${nx * ny}`);
  }
  if (!(physicalWidthMm > 0) || !(physicalHeightMm > 0)) {
    throw new RangeError('physical dimensions must be positive');
  }
  return {
    name,
    nx,
    ny,
    raw: values,
    physicalWidthMm: physicalWidthMm,
    physicalHeightMm: physicalHeightMm,
    nodataRaw: nodataEnabled ? Math.round(nodataRaw) : null,
    source,
  };
}

export function cellIndex(field, i, j) {
  return j * field.nx + i;
}

export function isNoDataAt(field, k) {
  return field.nodataRaw !== null && field.raw[k] === field.nodataRaw;
}

/** Signed relief height in mm for sample k under the current mapping. */
export function zMm(field, k, params) {
  const p = params;
  return (field.raw[k] / 65535 - p.zeroNorm) * p.spanMm * p.heightScale;
}

export function gridPitchMm(field) {
  return { dx: field.physicalWidthMm / field.nx, dy: field.physicalHeightMm / field.ny };
}

/** World X/Y (mm) of sample (i, j) center. */
export function sampleXY(field, i, j) {
  const { dx, dy } = gridPitchMm(field);
  return {
    x: (i + 0.5) * dx - field.physicalWidthMm / 2,
    y: field.physicalHeightMm / 2 - (j + 0.5) * dy,
  };
}

/**
 * Classification of a sample. 'edge' is reported separately via edgeMask so a
 * border cell that is also negative/nodata keeps its primary data class.
 */
export function dataClassAt(field, k, params) {
  if (isNoDataAt(field, k)) return 'nodata';
  if (zMm(field, k, params) < -1e-6) return 'negative';
  return 'normal';
}

/** Uint8 mask: 1 for the outermost sample ring (the image edge). */
export function edgeMask(field) {
  const mask = new Uint8Array(field.nx * field.ny);
  const { nx, ny } = field;
  for (let i = 0; i < nx; i += 1) {
    mask[i] = 1;
    mask[(ny - 1) * nx + i] = 1;
  }
  for (let j = 0; j < ny; j += 1) {
    mask[j * nx] = 1;
    mask[j * nx + nx - 1] = 1;
  }
  return mask;
}

export function countClasses(field, params) {
  const counts = { normal: 0, negative: 0, nodata: 0, edge: 0, edgeNegative: 0, edgeNodata: 0 };
  const edge = edgeMask(field);
  for (let k = 0; k < field.raw.length; k += 1) {
    const cls = dataClassAt(field, k, params);
    counts[cls] += 1;
    if (edge[k]) {
      counts.edge += 1;
      if (cls === 'negative') counts.edgeNegative += 1;
      if (cls === 'nodata') counts.edgeNodata += 1;
    }
  }
  return counts;
}

/**
 * Area-average downsample for very large inputs so interactive rendering and
 * shadow tracing stay bounded. No-data blocks stay no-data only when the whole
 * block is missing; otherwise valid samples are averaged.
 */
export function downsampleField(field, maxSide = 1024) {
  const scale = Math.max(field.nx / maxSide, field.ny / maxSide, 1);
  if (scale <= 1) return field;
  const nx = Math.max(2, Math.round(field.nx / scale));
  const ny = Math.max(2, Math.round(field.ny / scale));
  const raw = new Uint16Array(nx * ny);
  for (let j = 0; j < ny; j += 1) {
    const j0 = Math.floor((j * field.ny) / ny);
    const j1 = Math.max(j0 + 1, Math.floor(((j + 1) * field.ny) / ny));
    for (let i = 0; i < nx; i += 1) {
      const i0 = Math.floor((i * field.nx) / nx);
      const i1 = Math.max(i0 + 1, Math.floor(((i + 1) * field.nx) / nx));
      let sum = 0;
      let valid = 0;
      let total = 0;
      for (let bj = j0; bj < j1; bj += 1) {
        for (let bi = i0; bi < i1; bi += 1) {
          const k = bj * field.nx + bi;
          total += 1;
          if (!isNoDataAt(field, k)) {
            sum += field.raw[k];
            valid += 1;
          }
        }
      }
      const outK = j * nx + i;
      if (valid === 0 || (field.nodataRaw !== null && valid / total < 0.5)) {
        raw[outK] = field.nodataRaw ?? 65535;
      } else {
        raw[outK] = Math.round(sum / valid);
      }
    }
  }
  return createField({
    name: field.name,
    nx,
    ny,
    raw,
    physicalWidthMm: field.physicalWidthMm,
    physicalHeightMm: field.physicalHeightMm,
    nodataRaw: field.nodataRaw ?? DEFAULT_PARAMS.nodataRaw,
    nodataEnabled: field.nodataRaw !== null,
    source: field.source,
  });
}

/** Load a field from encoded PNG bytes (16-bit or 8-bit gray/RGB/RGBA). */
export async function fieldFromPNG(bytes, options = {}) {
  const { decodePNG, samplesFromDecoded } = await import('./png.js');
  const decoded = await decodePNG(bytes);
  const { width, height, gray, alpha } = samplesFromDecoded(decoded);
  const nodataRaw = options.nodataRaw ?? DEFAULT_PARAMS.nodataRaw;
  const nodataEnabled = options.nodataEnabled ?? true;
  if (alpha) {
    // Transparent pixels are unambiguous no-data in a height map.
    for (let k = 0; k < gray.length; k += 1) {
      if (alpha[k] === 0) gray[k] = nodataRaw;
    }
  }
  return createField({
    name: options.name ?? 'imported-heightmap',
    nx: width,
    ny: height,
    raw: gray,
    physicalWidthMm: options.physicalWidthMm ?? DEFAULT_PARAMS.physicalWidthMm,
    physicalHeightMm: options.physicalHeightMm ?? DEFAULT_PARAMS.physicalHeightMm,
    nodataRaw,
    nodataEnabled,
    source: 'png',
  });
}
