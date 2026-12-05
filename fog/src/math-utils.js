// Minimal vector / intersection helpers. No third-party dependencies.
// Vectors are plain [x, y, z] arrays.

export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
export const lerp = (a, b, t) => a + (b - a) * t;

export const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const scale = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
export const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

export function cross(a, b) {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

export function length(a) {
  return Math.hypot(a[0], a[1], a[2]);
}

export function normalize(a) {
  const len = length(a);
  if (len < 1e-12) return [0, 0, 0];
  return [a[0] / len, a[1] / len, a[2] / len];
}

const EPS = 1e-9;

/**
 * Ray vs axis-aligned box (slab method).
 * Returns the enter/exit parametric interval clamped to t >= 0, or null when
 * the ray misses the box. Direction must be a unit-length vector.
 */
export function rayBox(origin, dir, minCorner, maxCorner) {
  let t0 = -Infinity;
  let t1 = Infinity;
  for (let axis = 0; axis < 3; axis += 1) {
    const o = origin[axis];
    const d = dir[axis];
    const lo = minCorner[axis];
    const hi = maxCorner[axis];
    if (Math.abs(d) < EPS) {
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

/**
 * Ray vs finite cylinder whose axis is +Y.
 * base = center of the bottom cap, height extends along +Y.
 * Returns the nearest positive t, or null.
 */
export function rayCylinder(origin, dir, base, height, radius) {
  const ox = origin[0] - base[0];
  const oz = origin[2] - base[2];
  const oy = origin[1] - base[1];
  const candidates = [];

  // Lateral surface (infinite cylinder in xz), then reject by y range.
  const a = dir[0] * dir[0] + dir[2] * dir[2];
  const b = 2 * (ox * dir[0] + oz * dir[2]);
  const c = ox * ox + oz * oz - radius * radius;
  if (a > EPS) {
    const disc = b * b - 4 * a * c;
    if (disc >= 0) {
      const root = Math.sqrt(disc);
      for (const t of [(-b - root) / (2 * a), (-b + root) / (2 * a)]) {
        if (t >= 0) {
          const y = oy + dir[1] * t;
          if (y >= -EPS && y <= height + EPS) candidates.push(t);
        }
      }
    }
  }

  // Bottom and top caps.
  if (Math.abs(dir[1]) > EPS) {
    for (const capY of [0, height]) {
      const t = (capY - oy) / dir[1];
      if (t >= 0) {
        const x = ox + dir[0] * t;
        const z = oz + dir[2] * t;
        if (x * x + z * z <= radius * radius + EPS) candidates.push(t);
      }
    }
  }

  if (candidates.length === 0) return null;
  return Math.min(...candidates);
}
