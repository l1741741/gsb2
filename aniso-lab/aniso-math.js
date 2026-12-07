// aniso-math.js — 各向异性高光校样的纯数学部分。
// 不依赖 DOM / WebGL，可同时被浏览器页面和 Node 测试引用。
//
// 约定（与页面 UI 的说明一致）：
// - 方向图 RG 通道编码 UV 空间内的二维方向：dir = (R, G) * 2 - 1，
//   即 (1,0) 表示沿 +U，(0,1) 表示沿 +V。B 通道忽略。
// - 各几何体的 UV / 切线方向：
//   平板：+U → 世界 +X（向右），+V → 世界 +Y（向上），法线 +Z。
//   圆柱：轴线沿 Y；+U → 环绕方向（从 +X 轴向 +Z 轴逆时针，俯视），+V → 沿高度向上。
//         接缝位于 u = 0 / 1，即世界 +X 处。
//   方盒：每个面独立 UV，正面(+Z) +U→+X、+V→+Y；其余面见 buildGeometry 注释。
// - 粗糙度：roughU = 沿纹理方向，roughV = 垂直纹理方向。两者相等时退化为各向同性，
//   此时旋转纹理方向不得改变高光（tests 中有数值验证）。

export const TAU = Math.PI * 2;

// ---------- vec3 ----------
export const v3 = {
  add: (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]],
  sub: (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]],
  scale: (a, s) => [a[0] * s, a[1] * s, a[2] * s],
  dot: (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2],
  cross: (a, b) => [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ],
  len: (a) => Math.hypot(a[0], a[1], a[2]),
  norm(a) {
    const l = Math.hypot(a[0], a[1], a[2]) || 1;
    return [a[0] / l, a[1] / l, a[2] / l];
  },
  mix: (a, b, t) => [
    a[0] + (b[0] - a[0]) * t,
    a[1] + (b[1] - a[1]) * t,
    a[2] + (b[2] - a[2]) * t,
  ],
};

// ---------- 各向异性 GGX（与页面片元着色器逐项对应） ----------
// N, Tt 为单位向量；Tt 为"沿纹理"方向的世界向量。V、L 指向相机和灯。
export function shadeAniso({ N, Tt, V, L, roughU, roughV, albedo = [0.7, 0.7, 0.72], metal = 1.0, specScale = 1.0, lightColor = [1, 1, 1] }) {
  const Bt = v3.norm(v3.cross(N, Tt));
  const ndl = v3.dot(N, L);
  const ambient = albedo.map((c) => c * 0.04);
  if (ndl <= 0) {
    return { spec: [0, 0, 0], total: ambient, D: 0, G: 0, ndl };
  }
  const H = v3.norm(v3.add(V, L));
  const ndv = Math.max(v3.dot(N, V), 1e-4);
  const ndh = Math.max(v3.dot(N, H), 0);
  const ax = Math.max(roughU, 0.03) ** 2;
  const ay = Math.max(roughV, 0.03) ** 2;
  const tdx = v3.dot(Tt, H);
  const tdy = v3.dot(Bt, H);
  const dden = (tdx * tdx) / (ax * ax) + (tdy * tdy) / (ay * ay) + ndh * ndh;
  const D = 1 / (Math.PI * ax * ay * dden * dden);

  const lambda = (w) => {
    const ndw = Math.max(v3.dot(N, w), 1e-4);
    const a2 = ax * ax * v3.dot(Tt, w) ** 2 + ay * ay * v3.dot(Bt, w) ** 2;
    return 0.5 * (-1 + Math.sqrt(1 + a2 / (ndw * ndw)));
  };
  const G = 1 / (1 + lambda(V) + lambda(L));

  const F0 = v3.mix([0.04, 0.04, 0.04], albedo, metal);
  const hv = Math.max(v3.dot(H, V), 0);
  const F = F0.map((f) => f + (1 - f) * Math.pow(1 - hv, 5));

  const spec = F.map((f, i) => f * ((D * G) / (4 * ndv * ndl)) * specScale * lightColor[i] * ndl);
  const diff = albedo.map((c, i) => (1 - F[i]) * (1 - metal) * (c / Math.PI) * lightColor[i] * ndl);
  const total = ambient.map((a, i) => a + diff[i] + spec[i]);
  return { spec, total, D, G, ndl };
}

// ---------- 方向图 ----------
// map: { size, data: Uint8Array(size*size*4) }，RG 编码方向。
export const DIR_MAP_DEFAULT_SIZE = 256;

export function encodeDir2(dx, dy) {
  return [Math.round((dx * 0.5 + 0.5) * 255), Math.round((dy * 0.5 + 0.5) * 255)];
}

// kind: 'straight' 直纹 | 'zones' 方向分区 | 'uniform' 均匀
// angleDeg: 直纹/均匀使用的角度（度，UV 空间内，0 = 沿 +U）。
export function makeDirectionMap(kind, size = DIR_MAP_DEFAULT_SIZE, angleDeg = 0) {
  const data = new Uint8Array(size * size * 4);
  const set = (i, dx, dy) => {
    const [r, g] = encodeDir2(dx, dy);
    data[i] = r; data[i + 1] = g; data[i + 2] = 128; data[i + 3] = 255;
  };
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;
      const u = (x + 0.5) / size;
      const v = (y + 0.5) / size;
      let a;
      if (kind === 'zones') {
        // 方向分区：u 分 4 带（0°/90°/45°/0°），v 上半整体加 45°。
        // 首带与末带角度相同（u=0 与 u=1 边缘同为 0°/45°），
        // 因此方向图作为 u 的函数是周期的，贴在圆柱上时接缝两侧连续。
        const band = u < 0.25 ? 0 : u < 0.5 ? 90 : u < 0.75 ? 45 : 0;
        a = band + (v >= 0.5 ? 45 : 0);
      } else {
        // straight 与 uniform 都是常量方向；uniform 固定 0°，用于各向同性极限核对。
        a = kind === 'uniform' ? 0 : angleDeg;
      }
      const rad = (a * Math.PI) / 180;
      set(i, Math.cos(rad), Math.sin(rad));
    }
  }
  return { kind, size, data };
}

// 采样方向图：u 方向 REPEAT（圆柱环绕连续），v 方向 CLAMP。双线性，与着色器 LINEAR 一致。
// 返回 UV 空间单位方向 [dx, dy]；图中零向量回退为 [1,0]（沿 U，与着色器一致）。
export function sampleDirection(map, u, v) {
  const { size, data } = map;
  u = ((u % 1) + 1) % 1;
  v = Math.min(Math.max(v, 0), 1);
  const fx = u * size - 0.5;
  const fy = v * size - 0.5;
  const x0 = Math.floor(fx), y0 = Math.floor(fy);
  const tx = fx - x0, ty = fy - y0;
  const at = (x, y) => {
    const xx = ((x % size) + size) % size;
    const yy = Math.min(Math.max(y, 0), size - 1);
    const i = (yy * size + xx) * 4;
    return [data[i] / 255 * 2 - 1, data[i + 1] / 255 * 2 - 1];
  };
  const d00 = at(x0, y0), d10 = at(x0 + 1, y0), d01 = at(x0, y0 + 1), d11 = at(x0 + 1, y0 + 1);
  let dx = 0, dy = 0;
  for (const [d, w] of [[d00, (1 - tx) * (1 - ty)], [d10, tx * (1 - ty)], [d01, (1 - tx) * ty], [d11, tx * ty]]) {
    dx += d[0] * w; dy += d[1] * w;
  }
  if (dx * dx + dy * dy < 1e-8) return [1, 0];
  const l = Math.hypot(dx, dy);
  return [dx / l, dy / l];
}

// UV 方向附加旋转（度），对应着色器里的 uRot。
export function rotateDir2([dx, dy], angleDeg) {
  const r = (angleDeg * Math.PI) / 180;
  const c = Math.cos(r), s = Math.sin(r);
  return [dx * c - dy * s, dx * s + dy * c];
}

// 由几何切线/法线 + UV 方向得到世界空间"沿纹理"方向。
export function directionToWorld(tangent, normal, [dx, dy]) {
  const T = v3.norm(v3.sub(tangent, v3.scale(normal, v3.dot(tangent, normal))));
  const B = v3.cross(normal, T);
  return v3.norm(v3.add(v3.scale(T, dx), v3.scale(B, dy)));
}

// ---------- 几何 ----------
// 返回 { positions, normals, tangents, uvs, indices }（切线为"沿 +U"的世界方向）。
export function buildGeometry(shape) {
  if (shape === 'plane') return buildPlane();
  if (shape === 'cylinder') return buildCylinder();
  if (shape === 'box') return buildBox();
  throw new Error(`未知形体: ${shape}`);
}

function buildPlane() {
  // XY 平面，法线 +Z，x,y ∈ [-1,1]；+U→+X，+V→+Y。
  const positions = [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0];
  const normals = [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1];
  const tangents = [1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0];
  const uvs = [0, 0, 1, 0, 1, 1, 0, 1];
  const indices = [0, 1, 2, 0, 2, 3];
  return { positions, normals, tangents, uvs, indices };
}

export const CYLINDER = { radius: 0.65, height: 1.6, segments: 96 };

function buildCylinder() {
  const { radius: r, height: h, segments: seg } = CYLINDER;
  const positions = [], normals = [], tangents = [], uvs = [], indices = [];
  // 侧面：theta ∈ [0, 2π]，u = theta/2π（接缝在 +X），v 沿高度。
  for (let i = 0; i <= seg; i++) {
    const th = (i / seg) * TAU;
    const c = Math.cos(th), s = Math.sin(th);
    for (let j = 0; j <= 1; j++) {
      const y = -h / 2 + j * h;
      positions.push(r * c, y, r * s);
      normals.push(c, 0, s);
      tangents.push(-s, 0, c); // d(pos)/d(theta)，即 +U 方向
      uvs.push(i / seg, j);
    }
  }
  for (let i = 0; i < seg; i++) {
    const a = i * 2, b = i * 2 + 2;
    indices.push(a, b, a + 1, b, b + 1, a + 1);
  }
  // 上下盖：平面 UV，+U→+X，+V→+Z（顶盖）/ +V→-Z（底盖）。
  for (const [y, ny, vSign] of [[h / 2, 1, 1], [-h / 2, -1, -1]]) {
    const base = positions.length / 3;
    positions.push(0, y, 0); normals.push(0, ny, 0); tangents.push(1, 0, 0); uvs.push(0.5, 0.5);
    for (let i = 0; i <= seg; i++) {
      const th = (i / seg) * TAU;
      const c = Math.cos(th), s = Math.sin(th);
      positions.push(r * c, y, r * s);
      normals.push(0, ny, 0);
      tangents.push(1, 0, 0);
      uvs.push(0.5 + 0.5 * c, 0.5 + 0.5 * s * vSign);
    }
    for (let i = 0; i < seg; i++) {
      if (ny > 0) indices.push(base, base + 1 + i, base + 2 + i);
      else indices.push(base, base + 2 + i, base + 1 + i);
    }
  }
  return { positions, normals, tangents, uvs, indices };
}

export const BOX = { half: 0.6 };

function buildBox() {
  // 每面 4 顶点。面顺序与 uv 约定（局部 +U/+V 对应的世界轴）：
  // +Z: U→+X V→+Y | -Z: U→-X V→+Y | +X: U→-Z V→+Y | -X: U→+Z V→+Y | +Y: U→+X V→-Z | -Y: U→+X V→+Z
  const h = BOX.half;
  const faces = [
    { n: [0, 0, 1], t: [1, 0, 0], corners: [[-h, -h, h], [h, -h, h], [h, h, h], [-h, h, h]] },
    { n: [0, 0, -1], t: [-1, 0, 0], corners: [[h, -h, -h], [-h, -h, -h], [-h, h, -h], [h, h, -h]] },
    { n: [1, 0, 0], t: [0, 0, -1], corners: [[h, -h, h], [h, -h, -h], [h, h, -h], [h, h, h]] },
    { n: [-1, 0, 0], t: [0, 0, 1], corners: [[-h, -h, -h], [-h, -h, h], [-h, h, h], [-h, h, -h]] },
    { n: [0, 1, 0], t: [1, 0, 0], corners: [[-h, h, h], [h, h, h], [h, h, -h], [-h, h, -h]] },
    { n: [0, -1, 0], t: [1, 0, 0], corners: [[-h, -h, -h], [h, -h, -h], [h, -h, h], [-h, -h, h]] },
  ];
  const positions = [], normals = [], tangents = [], uvs = [], indices = [];
  for (const f of faces) {
    const base = positions.length / 3;
    const faceUvs = [[0, 0], [1, 0], [1, 1], [0, 1]];
    f.corners.forEach((p, i) => {
      positions.push(...p);
      normals.push(...f.n);
      tangents.push(...f.t);
      uvs.push(...faceUvs[i]);
    });
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  return { positions, normals, tangents, uvs, indices };
}

// ---------- 射线拾取 ----------
// 返回 { t, point, normal, tangent, uv } 或 null。tangent 为"沿 +U"世界方向。
export function raycast(shape, ro, rd) {
  if (shape === 'plane') return rayPlane(ro, rd);
  if (shape === 'cylinder') return rayCylinder(ro, rd);
  if (shape === 'box') return rayBox(ro, rd);
  throw new Error(`未知形体: ${shape}`);
}

function hit(t, point, normal, tangent, uv) {
  return { t, point, normal, tangent, uv };
}

function rayPlane(ro, rd) {
  if (Math.abs(rd[2]) < 1e-9) return null;
  const t = -ro[2] / rd[2];
  if (t <= 1e-4) return null;
  const p = v3.add(ro, v3.scale(rd, t));
  if (Math.abs(p[0]) > 1 || Math.abs(p[1]) > 1) return null;
  return hit(t, p, [0, 0, 1], [1, 0, 0], [(p[0] + 1) / 2, (p[1] + 1) / 2]);
}

function rayCylinder(ro, rd) {
  const { radius: r, height: h } = CYLINDER;
  let best = null;
  // 侧面
  const a = rd[0] * rd[0] + rd[2] * rd[2];
  if (a > 1e-12) {
    const b = 2 * (ro[0] * rd[0] + ro[2] * rd[2]);
    const c = ro[0] * ro[0] + ro[2] * ro[2] - r * r;
    const disc = b * b - 4 * a * c;
    if (disc >= 0) {
      const sq = Math.sqrt(disc);
      for (const t of [(-b - sq) / (2 * a), (-b + sq) / (2 * a)]) {
        if (t <= 1e-4) continue;
        const p = v3.add(ro, v3.scale(rd, t));
        if (Math.abs(p[1]) > h / 2) continue;
        const n = v3.norm([p[0], 0, p[2]]);
        const th = Math.atan2(n[2], n[0]);
        const u = ((th / TAU) % 1 + 1) % 1;
        const tan = [-n[2], 0, n[0]];
        const v = (p[1] + h / 2) / h;
        if (!best || t < best.t) best = hit(t, p, n, tan, [u, v]);
      }
    }
  }
  // 端盖
  for (const [y, ny, vSign] of [[h / 2, 1, 1], [-h / 2, -1, -1]]) {
    if (Math.abs(rd[1]) < 1e-9) continue;
    const t = (y - ro[1]) / rd[1];
    if (t <= 1e-4) continue;
    const p = v3.add(ro, v3.scale(rd, t));
    if (p[0] * p[0] + p[2] * p[2] > r * r) continue;
    const uv = [0.5 + (0.5 * p[0]) / r, 0.5 + ((0.5 * p[2]) / r) * vSign];
    if (!best || t < best.t) best = hit(t, p, [0, ny, 0], [1, 0, 0], uv);
  }
  return best;
}

function rayBox(ro, rd) {
  const h = BOX.half;
  let tmin = -Infinity, tmax = Infinity, axis = -1, sign = 0;
  for (let i = 0; i < 3; i++) {
    if (Math.abs(rd[i]) < 1e-9) {
      if (Math.abs(ro[i]) > h) return null;
      continue;
    }
    let t1 = (-h - ro[i]) / rd[i], t2 = (h - ro[i]) / rd[i];
    let s = -1;
    if (t1 > t2) { [t1, t2] = [t2, t1]; s = 1; }
    if (t1 > tmin) { tmin = t1; axis = i; sign = s; }
    tmax = Math.min(tmax, t2);
  }
  if (tmax < tmin || tmax <= 1e-4 || axis < 0) return null;
  const t = tmin > 1e-4 ? tmin : tmax;
  const p = v3.add(ro, v3.scale(rd, t));
  const n = [0, 0, 0];
  n[axis] = sign;
  // 与 buildBox 的面约定一致地求 UV 和切线
  let u, v, tan;
  const q = (x) => (x + h) / (2 * h);
  if (axis === 2 && sign > 0) { u = q(p[0]); v = q(p[1]); tan = [1, 0, 0]; }
  else if (axis === 2) { u = 1 - q(p[0]); v = q(p[1]); tan = [-1, 0, 0]; }
  else if (axis === 0 && sign > 0) { u = 1 - q(p[2]); v = q(p[1]); tan = [0, 0, -1]; }
  else if (axis === 0) { u = q(p[2]); v = q(p[1]); tan = [0, 0, 1]; }
  else if (axis === 1 && sign > 0) { u = q(p[0]); v = 1 - q(p[2]); tan = [1, 0, 0]; }
  else { u = q(p[0]); v = q(p[2]); tan = [1, 0, 0]; }
  return hit(t, p, n, tan, [u, v]);
}

// ---------- 相机辅助 ----------
// 方位角 0° = 位于 +Z（正对平板正面 / 方盒正面），90° = 位于 +X（正对圆柱接缝）。
export function orbitEye(azDeg, elDeg, dist) {
  const az = (azDeg * Math.PI) / 180, el = (elDeg * Math.PI) / 180;
  return [
    dist * Math.cos(el) * Math.sin(az),
    dist * Math.sin(el),
    dist * Math.cos(el) * Math.cos(az),
  ];
}

// 由相机参数构造像素射线（fovY 单位度，ndcX/ndcY ∈ [-1,1]）。
export function pixelRay(eye, target, up, fovYDeg, aspect, ndcX, ndcY) {
  const fwd = v3.norm(v3.sub(target, eye));
  const right = v3.norm(v3.cross(fwd, up));
  const upv = v3.cross(right, fwd);
  const ty = Math.tan((fovYDeg * Math.PI) / 360);
  const tx = ty * aspect;
  const dir = v3.add(fwd, v3.add(v3.scale(right, ndcX * tx), v3.scale(upv, ndcY * ty)));
  return v3.norm(dir);
}
