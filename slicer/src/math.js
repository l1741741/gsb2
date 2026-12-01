// Minimal vector/plane math. All vectors are plain [x, y, z] arrays.
// No third-party dependencies so the same modules run in Node and the browser.

export function vec(x = 0, y = 0, z = 0) {
  return [x, y, z];
}

export function finiteNumber(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${name} must be a finite number`);
  }
  return value;
}

export function toVector3(value, name = 'vector') {
  if (!Array.isArray(value) || value.length !== 3) {
    throw new TypeError(`${name} must be a [x, y, z] array`);
  }
  return value.map((component, index) =>
    finiteNumber(component, `${name}[${index}]`));
}

export function add(a, b) {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

export function sub(a, b) {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

export function scale(a, factor) {
  finiteNumber(factor, 'scale factor');
  return [a[0] * factor, a[1] * factor, a[2] * factor];
}

export function dot(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

export function cross(a, b) {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

export function lengthOf(a) {
  return Math.hypot(a[0], a[1], a[2]);
}

export function normalize(a) {
  const length = lengthOf(a);
  if (length === 0) throw new RangeError('cannot normalize a zero-length vector');
  return [a[0] / length, a[1] / length, a[2] / length];
}

export function round3(value, decimals = 6) {
  if (!Number.isFinite(value)) return value;
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

// Build an orthonormal frame (u, v, normal) for a plane. `hint` optionally
// pins the in-plane u direction (its projection onto the plane is used),
// which keeps on-screen axes stable while the user tilts the plane.
export function planeFrame(origin, normal, hint) {
  const o = toVector3(origin, 'plane origin');
  const n = normalize(toVector3(normal, 'plane normal'));

  let u = null;
  if (hint !== undefined && hint !== null) {
    const h = toVector3(hint, 'plane direction hint');
    const projected = sub(h, scale(n, dot(h, n)));
    if (lengthOf(projected) > 1e-12 * Math.max(1, lengthOf(h))) {
      u = normalize(projected);
    }
  }
  if (u === null) {
    // Reference axis least aligned with the normal avoids a degenerate cross.
    // For the default z normal, helper = x gives v = n x helper = y and
    // u = v x n = x, so slice coordinates match world x/y one-to-one.
    const helper = Math.abs(dot(n, [1, 0, 0])) < 0.9 ? [1, 0, 0] : [0, 0, 1];
    const v = normalize(cross(n, helper));
    u = cross(v, n);
  }
  // Orthonormal, right-handed: u x v = n, equivalently v = n x u.
  const v = cross(n, u);
  return { origin: o, normal: n, u, v };
}
