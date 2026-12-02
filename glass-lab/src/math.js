// 极简 column-major mat4 / vec3（与 WebGL 一致），无第三方依赖。

export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
export const lerp = (a, b, t) => a + (b - a) * t;

export function vec3Sub(a, b) { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }
export function vec3Add(a, b) { return [a[0] + b[0], a[1] + b[1], a[2] + b[2]]; }
export function vec3Scale(a, s) { return [a[0] * s, a[1] * s, a[2] * s]; }
export function vec3Dot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
export function vec3Cross(a, b) {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}
export function vec3Normalize(a) {
  const l = Math.hypot(a[0], a[1], a[2]) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
}

export function mat4Identity() {
  return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
}

// 返回 a * b（column-major）
export function mat4Multiply(a, b) {
  const out = new Float32Array(16);
  for (let col = 0; col < 4; col++) {
    for (let row = 0; row < 4; row++) {
      let s = 0;
      for (let k = 0; k < 4; k++) s += a[k * 4 + row] * b[col * 4 + k];
      out[col * 4 + row] = s;
    }
  }
  return out;
}

export function mat4Perspective(fovyRad, aspect, near, far) {
  const f = 1 / Math.tan(fovyRad / 2);
  const nf = 1 / (near - far);
  const out = new Float32Array(16);
  out[0] = f / aspect;
  out[5] = f;
  out[10] = (far + near) * nf;
  out[11] = -1;
  out[14] = 2 * far * near * nf;
  return out;
}

export function mat4Ortho(l, r, b, t, n, f) {
  const out = new Float32Array(16);
  out[0] = 2 / (r - l);
  out[5] = 2 / (t - b);
  out[10] = -2 / (f - n);
  out[12] = -(r + l) / (r - l);
  out[13] = -(t + b) / (t - b);
  out[14] = -(f + n) / (f - n);
  out[15] = 1;
  return out;
}

export function mat4LookAt(eye, center, up) {
  const z = vec3Normalize(vec3Sub(eye, center));
  const x = vec3Normalize(vec3Cross(up, z));
  const y = vec3Cross(z, x);
  const out = new Float32Array(16);
  out[0] = x[0]; out[1] = y[0]; out[2] = z[0]; out[3] = 0;
  out[4] = x[1]; out[5] = y[1]; out[6] = z[1]; out[7] = 0;
  out[8] = x[2]; out[9] = y[2]; out[10] = z[2]; out[11] = 0;
  out[12] = -vec3Dot(x, eye);
  out[13] = -vec3Dot(y, eye);
  out[14] = -vec3Dot(z, eye);
  out[15] = 1;
  return out;
}

// T * Rz * Ry * Rx * S（本场景模型变换只用平移 + 地板/墙面的固定旋转）
export function mat4Compose({ tx = 0, ty = 0, tz = 0, rx = 0, ry = 0, rz = 0, sx = 1, sy = 1, sz = 1 }) {
  const cx = Math.cos(rx), sxr = Math.sin(rx);
  const cy = Math.cos(ry), syr = Math.sin(ry);
  const cz = Math.cos(rz), szr = Math.sin(rz);
  // 旋转矩阵（column-major 直接填）
  const rxm = new Float32Array([1, 0, 0, 0, 0, cx, sxr, 0, 0, -sxr, cx, 0, 0, 0, 0, 1]);
  const rym = new Float32Array([cy, 0, -syr, 0, 0, 1, 0, 0, syr, 0, cy, 0, 0, 0, 0, 1]);
  const rzm = new Float32Array([cz, szr, 0, 0, -szr, cz, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  const s = mat4Identity();
  s[0] = sx; s[5] = sy; s[10] = sz;
  const t = mat4Identity();
  t[12] = tx; t[13] = ty; t[14] = tz;
  return mat4Multiply(t, mat4Multiply(rzm, mat4Multiply(rym, mat4Multiply(rxm, s))));
}

// 世界点 → NDC（返回 [x, y, z, w]）
export function mat4Project(m, p) {
  const x = p[0], y = p[1], z = p[2];
  const cx = m[0] * x + m[4] * y + m[8] * z + m[12];
  const cy = m[1] * x + m[5] * y + m[9] * z + m[13];
  const cz = m[2] * x + m[6] * y + m[10] * z + m[14];
  const cw = m[3] * x + m[7] * y + m[11] * z + m[15];
  return [cx / cw, cy / cw, cz / cw, cw];
}

// 轨道相机状态 → 眼睛位置
export function orbitEye(o) {
  const sp = Math.sin(o.phi), cp = Math.cos(o.phi);
  return [
    o.target[0] + o.radius * sp * Math.sin(o.theta),
    o.target[1] + o.radius * cp,
    o.target[2] + o.radius * sp * Math.cos(o.theta),
  ];
}

// 轨道相机 → { vp, eye, fov }
export function orbitCamera(o, fovDeg, width, height) {
  const eye = orbitEye(o);
  const view = mat4LookAt(eye, o.target, [0, 1, 0]);
  const proj = mat4Perspective((fovDeg * Math.PI) / 180, width / height, 0.05, 80);
  return { vp: mat4Multiply(proj, view), eye, fov: fovDeg };
}

// 正交测量机位：正对测光 rig 的图案板（原点），按 contain 适配缓冲比例
export function measureCamera(width, height, layout) {
  const eye = [0, 0, 4.0];
  const center = [0, 0, 0];
  const view = mat4LookAt(eye, center, [0, 1, 0]);
  const proj = mat4Ortho(-layout.halfW, layout.halfW, -layout.halfH, layout.halfH, 0.1, 20);
  return { vp: mat4Multiply(proj, view), eye, fov: null };
}
