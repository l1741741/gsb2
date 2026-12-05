import { clamp } from './math-utils.js';

function finiteNumber(value, name) {
  if (!Number.isFinite(value)) {
    throw new TypeError(`${name} must be a finite number`);
  }
  return value;
}

function vec3(value, name) {
  if (!Array.isArray(value) || value.length !== 3 ||
      !value.every((component) => Number.isFinite(component))) {
    throw new TypeError(`${name} must be an array of three finite numbers`);
  }
  return [...value];
}

function rgb(value, name) {
  const color = vec3(value, name);
  for (const channel of color) {
    if (channel < 0 || channel > 1) {
      throw new RangeError(`${name} channels must be between 0 and 1`);
    }
  }
  return color;
}

/**
 * Regular 3D density grid on an axis-aligned box.
 *
 * origin      : minimum corner of the grid box
 * size        : full extent of the grid box
 * dimensions  : [nx, ny, nz] voxel counts
 * densities   : nx*ny*nz values, x fastest, then y, then z; 0 means empty
 *               (fully transparent), values are clamped to [0, 1]
 * color       : scattering color in linear RGB, each channel in [0, 1]
 *
 * Sample points use voxel centers; trilinear interpolation gives cell-centered
 * values inside the box and a continuous falloff to zero at the boundary, so
 * the empty space outside a grid is exactly transparent.
 */
export class DensityGrid {
  constructor({ name = 'grid', origin, size, dimensions, densities, color }) {
    this.name = String(name);
    this.origin = vec3(origin, 'origin');
    this.size = vec3(size, 'size');
    if (this.size.some((component) => component <= 0)) {
      throw new RangeError('size components must be positive');
    }
    if (!Array.isArray(dimensions) || dimensions.length !== 3 ||
        !dimensions.every((n) => Number.isInteger(n) && n >= 1)) {
      throw new TypeError('dimensions must be three positive integers');
    }
    this.dimensions = [...dimensions];
    const [nx, ny, nz] = this.dimensions;
    const expected = nx * ny * nz;
    if (!Array.isArray(densities) || densities.length !== expected ||
        !densities.every((d) => Number.isFinite(d))) {
      throw new TypeError(`densities must contain ${expected} finite numbers`);
    }
    // Stored clamped; density is an extinction coefficient multiplier and is
    // never negative.
    this.densities = Float32Array.from(densities, (d) => clamp(d, 0, 1));
    this.color = rgb(color, 'color');

    this.maxCorner = this.origin.map((o, axis) => o + this.size[axis]);
    this.voxelSize = this.size.map((s, axis) => s / this.dimensions[axis]);
  }

  index(ix, iy, iz) {
    const [nx, ny] = this.dimensions;
    return ix + nx * (iy + ny * iz);
  }

  cornerValue(ix, iy, iz) {
    const [nx, ny, nz] = this.dimensions;
    // Nearest valid cell for points on the outer boundary.
    const cx = clamp(ix, 0, nx - 1);
    const cy = clamp(iy, 0, ny - 1);
    const cz = clamp(iz, 0, nz - 1);
    return this.densities[this.index(cx, cy, cz)];
  }

  /**
   * Trilinearly interpolated density at a world-space point.
   * Returns 0 for any point outside the grid box, which is what makes empty
   * cells and out-of-grid space fully transparent.
   */
  sampleWorld(point) {
    for (let axis = 0; axis < 3; axis += 1) {
      if (point[axis] < this.origin[axis] || point[axis] > this.maxCorner[axis]) {
        return 0;
      }
    }
    const local = point.map((p, axis) => p - this.origin[axis]);
    // Continuous coordinate with 0 at the first voxel center and (n-1) at the
    // last voxel center; box boundary maps half a voxel beyond each end, where
    // nearest-corner lookup keeps the boundary value well defined.
    const f = local.map((l, axis) => {
      if (this.dimensions[axis] === 1) return 0;
      const centerCoord = l / this.voxelSize[axis] - 0.5;
      return clamp(centerCoord, 0, this.dimensions[axis] - 1);
    });
    const i0 = f.map((v) => Math.floor(v));
    const t = f.map((v, axis) => v - i0[axis]);
    const c = (dx, dy, dz) =>
      this.cornerValue(i0[0] + dx, i0[1] + dy, i0[2] + dz);

    const c000 = c(0, 0, 0);
    const c100 = c(1, 0, 0);
    const c010 = c(0, 1, 0);
    const c110 = c(1, 1, 0);
    const c001 = c(0, 0, 1);
    const c101 = c(1, 0, 1);
    const c011 = c(0, 1, 1);
    const c111 = c(1, 1, 1);

    const x00 = c000 + (c100 - c000) * t[0];
    const x10 = c010 + (c110 - c010) * t[0];
    const x01 = c001 + (c101 - c001) * t[0];
    const x11 = c011 + (c111 - c011) * t[0];
    const y0 = x00 + (x10 - x00) * t[1];
    const y1 = x01 + (x11 - x01) * t[1];
    return y0 + (y1 - y0) * t[2];
  }

  /** Axis-aligned enter/exit interval for a unit-direction ray, or null. */
  rayInterval(origin, dir) {
    const epsilon = 1e-9;
    let t0 = -Infinity;
    let t1 = Infinity;
    for (let axis = 0; axis < 3; axis += 1) {
      const o = origin[axis];
      const d = dir[axis];
      const lo = this.origin[axis] - epsilon;
      const hi = this.maxCorner[axis] + epsilon;
      if (Math.abs(d) < epsilon) {
        if (o < lo || o > hi) return null;
      } else {
        let ta = (lo - o) / d;
        let tb = (hi - o) / d;
        if (ta > tb) [ta, tb] = [tb, ta];
        t0 = Math.max(t0, ta);
        t1 = Math.min(t1, tb);
      }
    }
    if (t1 < Math.max(t0, 0)) return null;
    return [Math.max(0, t0), t1];
  }

  toJSON() {
    return {
      name: this.name,
      origin: this.origin,
      size: this.size,
      dimensions: this.dimensions,
      color: this.color,
      densities: Array.from(this.densities),
    };
  }

  static fromJSON(data) {
    return new DensityGrid(data);
  }
}

/** Build a fully transparent grid (every density zero). */
export function emptyDensities(dimensions) {
  const [nx, ny, nz] = dimensions;
  return new Array(nx * ny * nz).fill(0);
}

/** Build a uniform grid with the given constant density. */
export function uniformDensities(dimensions, density) {
  finiteNumber(density, 'density');
  const [nx, ny, nz] = dimensions;
  return new Array(nx * ny * nz).fill(clamp(density, 0, 1));
}
