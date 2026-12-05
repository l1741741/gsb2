import { rayBox, rayCylinder } from './math-utils.js';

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
 * Opaque scene geometry. Two shapes are enough for the proofing tool:
 * axis-aligned boxes and +Y cylinders. Every solid returns the nearest
 * positive ray hit distance; null means no intersection.
 */
export class Solid {
  constructor({ name, kind, color, intersect }) {
    this.name = String(name ?? kind);
    this.kind = kind;
    this.color = color;
    this._intersect = intersect;
  }

  intersect(origin, dir) {
    return this._intersect(origin, dir);
  }

  toJSON() {
    return { name: this.name, kind: this.kind, color: this.color, ...this._params };
  }
}

export function boxSolid({ name, minCorner, maxCorner, color }) {
  const lo = vec3(minCorner, 'minCorner');
  const hi = vec3(maxCorner, 'maxCorner');
  for (let axis = 0; axis < 3; axis += 1) {
    if (hi[axis] <= lo[axis]) {
      throw new RangeError('maxCorner must be strictly greater than minCorner on every axis');
    }
  }
  const solid = new Solid({
    name,
    kind: 'box',
    color: rgb(color, 'color'),
    intersect: (origin, dir) => {
      const hit = rayBox(origin, dir, lo, hi);
      return hit ? hit[0] : null;
    },
  });
  solid._params = { minCorner: lo, maxCorner: hi };
  return solid;
}

export function cylinderSolid({ name, base, height, radius, color }) {
  const center = vec3(base, 'base');
  if (!Number.isFinite(height) || height <= 0) {
    throw new RangeError('height must be positive');
  }
  if (!Number.isFinite(radius) || radius <= 0) {
    throw new RangeError('radius must be positive');
  }
  const solid = new Solid({
    name,
    kind: 'cylinder',
    color: rgb(color, 'color'),
    intersect: (origin, dir) => rayCylinder(origin, dir, center, height, radius),
  });
  solid._params = { base: center, height, radius };
  return solid;
}

export function solidFromJSON(data) {
  if (data.kind === 'box') {
    return boxSolid(data);
  }
  if (data.kind === 'cylinder') {
    return cylinderSolid(data);
  }
  throw new TypeError(`unknown solid kind: ${data.kind}`);
}
