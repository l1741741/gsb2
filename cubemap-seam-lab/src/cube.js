// 立方体贴图核心数学：面基向量、面内旋转、方向 <-> 面UV 互转、12 条边与 8 个角。
// 本模块不依赖 DOM，可同时用于浏览器界面与 node 测试。

export const FACES = ['+X', '-X', '+Y', '-Y', '+Z', '-Z'];

// 每个面的外法线 n、图像右方向 u、图像下方向 v（未旋转的基准朝向）。
export const BASIS = {
  '+X': { n: [1, 0, 0],  u: [0, 0, -1], v: [0, -1, 0] },
  '-X': { n: [-1, 0, 0], u: [0, 0, 1],  v: [0, -1, 0] },
  '+Y': { n: [0, 1, 0],  u: [1, 0, 0],  v: [0, 0, 1] },
  '-Y': { n: [0, -1, 0], u: [1, 0, 0],  v: [0, 0, -1] },
  '+Z': { n: [0, 0, 1],  u: [1, 0, 0],  v: [0, -1, 0] },
  '-Z': { n: [0, 0, -1], u: [-1, 0, 0], v: [0, -1, 0] },
};

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const normalize = (a) => {
  const len = Math.hypot(a[0], a[1], a[2]);
  return [a[0] / len, a[1] / len, a[2] / len];
};

export { dot, cross, normalize };

// 面 UV（s 向右、t 向下，可超出 [0,1] 用于跨面）-> 单位方向向量。
export function faceUVToDir(face, s, t) {
  const { n, u, v } = BASIS[face];
  const a = 2 * s - 1;
  const b = 2 * t - 1;
  return normalize([
    n[0] + u[0] * a + v[0] * b,
    n[1] + u[1] * a + v[1] * b,
    n[2] + u[2] * a + v[2] * b,
  ]);
}

// 单位方向向量 -> 主面与面 UV。
export function dirToFaceUV(d) {
  const ax = Math.abs(d[0]);
  const ay = Math.abs(d[1]);
  const az = Math.abs(d[2]);
  let face;
  if (ax >= ay && ax >= az) face = d[0] >= 0 ? '+X' : '-X';
  else if (ay >= az) face = d[1] >= 0 ? '+Y' : '-Y';
  else face = d[2] >= 0 ? '+Z' : '-Z';
  const { n, u, v } = BASIS[face];
  const denom = dot(d, n);
  return {
    face,
    s: 0.5 * (1 + dot(d, u) / denom),
    t: 0.5 * (1 + dot(d, v) / denom),
  };
}

// 面内旋转：r 表示图像贴到面上之前顺时针旋转的四分之一圈数（0..3）。
// 图像 UV (s,t) 顺时针转一次后到 (1-t, s)。
export function rotCWOnce(s, t) {
  return [1 - t, s];
}

// 图像 UV -> 面 UV（图像先顺时针转 r 圈再按基准朝向贴上面）。
export function imageUVToFaceUV(s, t, r) {
  let p = [s, t];
  const turns = ((r % 4) + 4) % 4;
  for (let i = 0; i < turns; i += 1) p = rotCWOnce(p[0], p[1]);
  return p;
}

// 面 UV -> 图像 UV（imageUVToFaceUV 的逆变换）。
export function faceUVToImageUV(s, t, r) {
  return imageUVToFaceUV(s, t, (4 - (((r % 4) + 4) % 4)) % 4);
}

const lexCompare = (a, b) => {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
};

// 12 条边。每条边由两个相邻面共享；行走方向固定为从字典序较小的角走向较大的角，
// 这样逐像素配对始终在“同一空间方向”上进行，某面上需要反向读取时由投影自然处理。
export const EDGES = (() => {
  const edges = [];
  for (let i = 0; i < FACES.length; i += 1) {
    for (let j = i + 1; j < FACES.length; j += 1) {
      const A = FACES[i];
      const B = FACES[j];
      const na = BASIS[A].n;
      const nb = BASIS[B].n;
      if (dot(na, nb) !== 0) continue; // 相对的面不相邻
      const axis = cross(na, nb); // 单位轴向（两个方向之一）
      const center = [na[0] + nb[0], na[1] + nb[1], na[2] + nb[2]];
      const cPlus = [center[0] + axis[0], center[1] + axis[1], center[2] + axis[2]];
      const cMinus = [center[0] - axis[0], center[1] - axis[1], center[2] - axis[2]];
      const from = lexCompare(cPlus, cMinus) <= 0 ? cPlus : cMinus;
      const to = from === cPlus ? cMinus : cPlus;
      const e = [(to[0] - from[0]) / 2, (to[1] - from[1]) / 2, (to[2] - from[2]) / 2];
      edges.push({ key: `${A}|${B}`, faces: [A, B], e, cornerFrom: from, cornerTo: to });
    }
  }
  return edges;
})();

// 边上一点：tau ∈ [-1, 1]，从 cornerFrom 到 cornerTo。
export function edgePoint(edge, tau) {
  const [A, B] = edge.faces;
  const na = BASIS[A].n;
  const nb = BASIS[B].n;
  return [
    na[0] + nb[0] + edge.e[0] * tau,
    na[1] + nb[1] + edge.e[1] * tau,
    na[2] + nb[2] + edge.e[2] * tau,
  ];
}

// 8 个角：符号三元组 + 交汇的三个面。
export const CORNERS = (() => {
  const corners = [];
  for (const sx of [-1, 1]) {
    for (const sy of [-1, 1]) {
      for (const sz of [-1, 1]) {
        const c = [sx, sy, sz];
        const faces = FACES.filter((f) => dot(BASIS[f].n, c) === 1);
        corners.push({ c, faces });
      }
    }
  }
  return corners;
})();

// 面某条边（图像四侧）跨过去的相邻面。
export function neighborAcross(face, side) {
  const { u, v } = BASIS[face];
  const dir = side === 'right' ? u
    : side === 'left' ? u.map((x) => -x)
      : side === 'bottom' ? v
        : v.map((x) => -x); // top
  return FACES.find((f) => dot(BASIS[f].n, dir) === 1);
}

// 把三维点投影到指定面的 UV（点应满足 dot(p, n) ≈ 1，即在面所在的平面上）。
export function projectPointToFaceUV(face, p) {
  const { n, u, v } = BASIS[face];
  const denom = dot(p, n);
  return [0.5 * (1 + dot(p, u) / denom), 0.5 * (1 + dot(p, v) / denom)];
}
