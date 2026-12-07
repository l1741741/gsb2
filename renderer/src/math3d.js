// 极简三维向量工具：所有向量均为普通长度 3 的数组 [x, y, z]。
// 不依赖任何第三方库，可同时在浏览器与 Node 测试中使用。

export function vec(x = 0, y = 0, z = 0) {
  return [x, y, z];
}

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
  const len = Math.hypot(a[0], a[1], a[2]);
  if (!(len > 0) || !Number.isFinite(len)) return [0, 0, 0];
  return [a[0] / len, a[1] / len, a[2] / len];
}

export function lerp(a, b, t) {
  return [
    a[0] + (b[0] - a[0]) * t,
    a[1] + (b[1] - a[1]) * t,
    a[2] + (b[2] - a[2]) * t,
  ];
}

// 三角形绕向法向量（未单位化的叉积），同时返回二倍面积。
export function triangleCross(a, b, c) {
  const e1 = sub(b, a);
  const e2 = sub(c, a);
  return cross(e1, e2);
}

export function triangleNormal(a, b, c) {
  return normalize(triangleCross(a, b, c));
}

// 三角形面积（非负）。
export function triangleArea(a, b, c) {
  return length(triangleCross(a, b, c)) / 2;
}

export function barycentricPoint(a, b, c, bary) {
  const [w0, w1, w2] = bary;
  return [
    w0 * a[0] + w1 * b[0] + w2 * c[0],
    w0 * a[1] + w1 * b[1] + w2 * c[1],
    w0 * a[2] + w1 * b[2] + w2 * c[2],
  ];
}

// 由重心坐标反算（Möller-Trumbore 给出的 u/v 对应顶点 b/c 的权重）。
export function baryFromUV(u, v) {
  return [1 - u - v, u, v];
}

export function formatNumber(value, digits = 4) {
  if (!Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  if (abs !== 0 && (abs < 0.001 || abs >= 1e6)) {
    return value.toExponential(Math.max(0, digits - 1));
  }
  return String(Number(value.toFixed(digits)));
}
