// 最小三维数学工具：向量、4x4 行主序矩阵、角度。
// 全部为纯函数，浏览器与 Node 共用。

export const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

export const deg2rad = (d) => (d * Math.PI) / 180;
export const rad2deg = (r) => (r * 180) / Math.PI;

export function sub3(a, b) {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

export function add3(a, b) {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

export function scale3(a, s) {
  return [a[0] * s, a[1] * s, a[2] * s];
}

export function dot3(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

export function cross3(a, b) {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

export function len3(a) {
  return Math.hypot(a[0], a[1], a[2]);
}

export function norm3(a) {
  const l = len3(a);
  if (!(l > 0)) return [0, 0, 0];
  return [a[0] / l, a[1] / l, a[2] / l];
}

// 三角形几何法向量（未归一化），顶点顺序决定朝向。
export function triangleNormal(a, b, c) {
  return cross3(sub3(b, a), sub3(c, a));
}

export function triangleArea(a, b, c) {
  return len3(triangleNormal(a, b, c)) * 0.5;
}

// 两个单位（或任意）法向量之间的夹角（度），范围 [0,180]。
export function angleBetweenDeg(n1, n2) {
  const l1 = len3(n1);
  const l2 = len3(n2);
  if (!(l1 > 0) || !(l2 > 0)) return 0;
  const cos = clamp(dot3(n1, n2) / (l1 * l2), -1, 1);
  return rad2deg(Math.acos(cos));
}

// ---- 4x4 行主序矩阵 ----
// m = [r0c0, r0c1, r0c2, r0c3, ...]

export function identityMat4() {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
}

export function mulMat4(a, b) {
  // 返回 a * b（先应用 b，再应用 a）
  const out = new Array(16).fill(0);
  for (let r = 0; r < 4; r++) {
    for (let c = 0; c < 4; c++) {
      let s = 0;
      for (let k = 0; k < 4; k++) s += a[r * 4 + k] * b[k * 4 + c];
      out[r * 4 + c] = s;
    }
  }
  return out;
}

export function translateMat4(t) {
  const m = identityMat4();
  m[3] = t[0] ?? 0;
  m[7] = t[1] ?? 0;
  m[11] = t[2] ?? 0;
  return m;
}

export function scaleMat4(s) {
  const m = identityMat4();
  m[0] = s[0] ?? 1;
  m[5] = s[1] ?? 1;
  m[10] = s[2] ?? 1;
  return m;
}

export function rotXMat4(rad) {
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return [1, 0, 0, 0, 0, c, -s, 0, 0, s, c, 0, 0, 0, 0, 1];
}

export function rotYMat4(rad) {
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return [c, 0, s, 0, 0, 1, 0, 0, -s, 0, c, 0, 0, 0, 0, 1];
}

export function rotZMat4(rad) {
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return [c, -s, 0, 0, s, c, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
}

// 由 scale / 欧拉角（度，[rx,ry,rz]，按 Rz*Ry*Rx 复合）/ translation 构造变换。
export function trsMat4({ scale = [1, 1, 1], rotationEulerDeg = [0, 0, 0], translation = [0, 0, 0] } = {}) {
  const [rx, ry, rz] = rotationEulerDeg.map(deg2rad);
  const r = mulMat4(mulMat4(rotZMat4(rz), rotYMat4(ry)), rotXMat4(rx));
  const rs = mulMat4(r, scaleMat4(scale));
  return mulMat4(translateMat4(translation), rs);
}

// 变换三维点（齐次 w=1）。
export function transformPoint(m, x, y, z) {
  return [
    m[0] * x + m[1] * y + m[2] * z + m[3],
    m[4] * x + m[5] * y + m[6] * z + m[7],
    m[8] * x + m[9] * y + m[10] * z + m[11],
  ];
}

export function bboxOfPoints(points) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < points.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      const v = points[i + k];
      if (v < min[k]) min[k] = v;
      if (v > max[k]) max[k] = v;
    }
  }
  if (!Number.isFinite(min[0])) return { min: [0, 0, 0], max: [0, 0, 0], center: [0, 0, 0], diag: 0 };
  const center = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
  const diag = Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]);
  return { min, max, center, diag };
}
