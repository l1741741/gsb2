// Small, dependency-free 3D vector helpers shared by the analyser and exporters.

export const EPS = 1e-12;

export function add(a, b) {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

export function sub(a, b) {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

export function scale(a, s) {
  return [a[0] * s, a[1] * s, a[2] * s];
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

export function length(a) {
  return Math.hypot(a[0], a[1], a[2]);
}

export function distance(a, b) {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

export function normalize(a) {
  const len = length(a);
  if (!(len > EPS)) return null;
  return [a[0] / len, a[1] / len, a[2] / len];
}

export function isFiniteVec(a) {
  return Array.isArray(a) && a.length === 3 && a.every(Number.isFinite);
}

/** Project `v` onto the plane with unit normal `n`; returns null when parallel. */
export function projectToPlane(v, n) {
  return sub(v, scale(n, dot(v, n)));
}

/** Triangle normal, scaled by twice the triangle area. */
export function triangleNormal(a, b, c) {
  return cross(sub(b, a), sub(c, a));
}

export function triangleArea(a, b, c) {
  return length(triangleNormal(a, b, c)) / 2;
}

/** Round to a decimal string for stable IDs and output. */
export function fmt(value, digits = 3) {
  if (!Number.isFinite(value)) return '0';
  const rounded = Math.round(value * 10 ** digits) / 10 ** digits;
  return Object.is(rounded, -0) ? '0' : String(rounded);
}
