// 零依赖三维向量工具，全部使用普通数组 [x, y, z]，不修改入参。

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

export function lengthSq(a) {
  return a[0] * a[0] + a[1] * a[1] + a[2] * a[2];
}

export function normalize(a) {
  const len = length(a);
  if (len <= 1e-12) return null;
  return [a[0] / len, a[1] / len, a[2] / len];
}

export function centroid(points) {
  let x = 0;
  let y = 0;
  let z = 0;
  for (const p of points) {
    x += p[0];
    y += p[1];
    z += p[2];
  }
  const n = points.length;
  return [x / n, y / n, z / n];
}

// 两单位向量夹角（度），输入会先夹紧，避免浮点误差产生 NaN。
export function angleDeg(a, b) {
  const na = normalize(a);
  const nb = normalize(b);
  if (!na || !nb) return null;
  const d = Math.max(-1, Math.min(1, dot(na, nb)));
  return (Math.acos(d) * 180) / Math.PI;
}

export function clone(a) {
  return [a[0], a[1], a[2]];
}

export function formatVec(a, digits = 4) {
  if (!a) return 'null';
  return `[${a.map((v) => v.toFixed(digits)).join(', ')}]`;
}

// 向量近似相等，用于导出后重新读入的比对。
export function approxEqual(a, b, eps = 1e-6) {
  if (a === null || b === null) return a === b;
  return (
    Math.abs(a[0] - b[0]) <= eps &&
    Math.abs(a[1] - b[1]) <= eps &&
    Math.abs(a[2] - b[2]) <= eps
  );
}
