// Minimal vec3 helpers on plain [x, y, z] arrays. Shared by the mesh core,
// the shading model and the WebGL viewer.

export function add(a, b) { return [a[0] + b[0], a[1] + b[1], a[2] + b[2]]; }
export function sub(a, b) { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }
export function scale(a, s) { return [a[0] * s, a[1] * s, a[2] * s]; }
export function dot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
export function cross(a, b) {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}
export function length(a) { return Math.hypot(a[0], a[1], a[2]); }
export function normalize(a) {
  const l = length(a);
  return l > 1e-12 ? scale(a, 1 / l) : [0, 0, 0];
}
export function addInPlace(acc, a) {
  acc[0] += a[0]; acc[1] += a[1]; acc[2] += a[2];
  return acc;
}
export function isFiniteVec(a) {
  return Array.isArray(a) && a.length === 3 && a.every(Number.isFinite);
}
export function almostEqual(a, b, eps = 1e-6) {
  return a.every((x, i) => Math.abs(x - b[i]) <= eps);
}
