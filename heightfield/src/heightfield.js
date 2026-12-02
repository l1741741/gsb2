// Height-field data model.
//
// A HeightField is an isometric (uniform x/y spacing) grid of normalized
// heights in the inclusive range [-1, 1] (signed mode) or [0, 1] (unsigned
// mode), plus a validity mask. The mask lets the renderer distinguish three
// conditions that all look like "a value" in a raw height map:
//
//   - valid surface cells (mask = true), including legitimate negative relief
//   - no-data cells (mask = false): holes, missing scans, unmeasured areas
//   - image edges: the outermost valid cells, reported separately by the
//     renderer so reviewers never mistake a border for a cast shadow
//
// Physical dimensions (physicalWidthMm / physicalHeightMm) describe the real
// plaque the height map represents. Normalized heights are converted to
// millimetres at render time via the amplitude parameter and the interactive
// z exaggeration factor, so changing vertical scale never changes lateral
// size.

import { clamp, lerp } from './math.js';

export const NODATA = Number.NaN;

export function isNoData(value) {
  return typeof value !== 'number' || Number.isNaN(value);
}

export class HeightField {
  constructor({
    width,
    height,
    values,
    mask,
    signed = false,
    physicalWidthMm,
    physicalHeightMm,
    amplitudeMm,
    source = 'unknown',
    metadata = {},
  }) {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 2 || height < 2) {
      throw new RangeError('height field width and height must be integers >= 2');
    }
    if (!(values instanceof Float32Array) || values.length !== width * height) {
      throw new TypeError('values must be a Float32Array of width * height normalized heights');
    }
    const expectedMin = signed ? -1 : 0;
    for (let i = 0; i < values.length; i += 1) {
      const value = values[i];
      if (!Number.isFinite(value) || value < expectedMin || value > 1) {
        throw new RangeError(`height value at index ${i} is outside [${expectedMin}, 1]`);
      }
    }
    if (!(mask instanceof Uint8Array) || mask.length !== width * height) {
      throw new TypeError('mask must be a Uint8Array of width * height flags');
    }
    if (![physicalWidthMm, physicalHeightMm, amplitudeMm].every(Number.isFinite)
        || physicalWidthMm <= 0 || physicalHeightMm <= 0 || amplitudeMm <= 0) {
      throw new RangeError('physical dimensions and amplitude must be positive finite millimetres');
    }
    this.width = width;
    this.height = height;
    this.values = values;
    this.mask = mask;
    this.signed = Boolean(signed);
    this.physicalWidthMm = physicalWidthMm;
    this.physicalHeightMm = physicalHeightMm;
    this.amplitudeMm = amplitudeMm;
    this.source = source;
    this.metadata = { ...metadata };
    // Grid points span the full physical extent: there are (n - 1) cells
    // between n sample points, so each cell is extent / (n - 1) millimetres.
    this.cellWidthMm = physicalWidthMm / (width - 1);
    this.cellHeightMm = physicalHeightMm / (height - 1);
  }

  indexAt(x, y) {
    return y * this.width + x;
  }

  isValid(x, y) {
    return x >= 0 && x < this.width && y >= 0 && y < this.height && this.mask[this.indexAt(x, y)] === 1;
  }

  get(x, y) {
    if (!this.isValid(x, y)) return NODATA;
    return this.values[this.indexAt(x, y)];
  }

  // Grid point (gx, gy) -> world millimetres. The grid is centered on the
  // origin with x to the right and y toward the top of the plaque.
  gridToWorld(gx, gy) {
    return [
      (gx / (this.width - 1) - 0.5) * this.physicalWidthMm,
      (0.5 - gy / (this.height - 1)) * this.physicalHeightMm,
    ];
  }

  // World (x, y) in millimetres -> fractional grid coordinates.
  worldToGrid(wx, wy) {
    return [
      (wx / this.physicalWidthMm + 0.5) * (this.width - 1),
      (0.5 - wy / this.physicalHeightMm) * (this.height - 1),
    ];
  }

  // Bilinear sample of normalized height at a world position. Returns NODATA
  // when the position is off the grid or any corner of the 2x2 sample is a
  // no-data cell, so holes never smear into neighboring valid relief.
  sampleNormalized(wx, wy) {
    const [fx, fy] = this.worldToGrid(wx, wy);
    if (fx < 0 || fx > this.width - 1 || fy < 0 || fy > this.height - 1) return NODATA;
    const x0 = Math.floor(fx);
    const y0 = Math.floor(fy);
    const x1 = Math.min(x0 + 1, this.width - 1);
    const y1 = Math.min(y0 + 1, this.height - 1);
    const tx = fx - x0;
    const ty = fy - y0;
    const v00 = this.get(x0, y0);
    const v10 = this.get(x1, y0);
    const v01 = this.get(x0, y1);
    const v11 = this.get(x1, y1);
    if ([v00, v10, v01, v11].some(isNoData)) return NODATA;
    const top = lerp(v00, v10, tx);
    const bottom = lerp(v01, v11, tx);
    return lerp(top, bottom, ty);
  }

  // Physical surface height in millimetres. `zExaggeration` stretches only
  // the vertical axis; lateral dimensions stay exactly physical.
  surfaceHeightMm(wx, wy, zExaggeration = 1) {
    const normalized = this.sampleNormalized(wx, wy);
    if (isNoData(normalized)) return NODATA;
    return normalized * this.amplitudeMm * zExaggeration;
  }

  // True if the outermost ring of the grid contains this cell, i.e. the
  // measurement ends there rather than continuing beyond the image border.
  isEdgeCell(x, y) {
    return x === 0 || y === 0 || x === this.width - 1 || y === this.height - 1;
  }

  stats() {
    let valid = 0;
    let min = Infinity;
    let max = -Infinity;
    let sum = 0;
    let negatives = 0;
    for (let i = 0; i < this.values.length; i += 1) {
      if (this.mask[i] !== 1) continue;
      const value = this.values[i];
      valid += 1;
      min = Math.min(min, value);
      max = Math.max(max, value);
      sum += value;
      if (value < 0) negatives += 1;
    }
    return {
      valid,
      missing: this.values.length - valid,
      min: valid ? min : NODATA,
      max: valid ? max : NODATA,
      mean: valid ? sum / valid : NODATA,
      negatives,
    };
  }
}

// Build a HeightField from decoded sample values and an explicit mask.
export function createHeightField(options) {
  const {
    width,
    height,
    values,
    mask,
    signed = false,
    physicalWidthMm,
    physicalHeightMm,
    amplitudeMm,
    source,
    metadata,
  } = options;
  const normalized = new Float32Array(width * height);
  for (let i = 0; i < values.length; i += 1) {
    normalized[i] = clamp(values[i], signed ? -1 : 0, 1);
  }
  const finalMask = mask ?? new Uint8Array(width * height).fill(1);
  return new HeightField({
    width,
    height,
    values: normalized,
    mask: finalMask,
    signed,
    physicalWidthMm,
    physicalHeightMm,
    amplitudeMm,
    source,
    metadata,
  });
}

// Convert a raw uint16 sample to a normalized height according to the
// field's signedness. Signed maps use the common offset convention
// (32768 = zero, 0 = -1, 65535 = +1); unsigned maps scale linearly.
export function normalizeUint16(sample, signed) {
  if (!signed) return sample / 65535;
  return clamp((sample - 32768) / 32768, -1, 1);
}

// Inverse of normalizeUint16, used by the exporters.
export function denormalizeToUint16(normalized, signed) {
  if (!signed) return Math.round(clamp(normalized, 0, 1) * 65535);
  return Math.round(clamp(normalized, -1, 1) * 32768 + 32768);
}
