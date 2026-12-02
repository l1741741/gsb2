// 极简三维数学与正交相机基元。零依赖，浏览器与 Node 共用。

export const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

export const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const scale = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
export const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a, b) => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
export const length = (a) => Math.hypot(a[0], a[1], a[2]);
export const normalize = (a) => {
  const l = Math.hypot(a[0], a[1], a[2]) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};

/**
 * 正交相机。
 * yaw/pitch 为角度；约定 yaw=0,pitch=0 时相机位于 +Z 方向、看向原点，
 * 屏幕右 = +X，屏幕上 = +Y（即零件正视图）。
 * 返回：
 *   c    从目标指向相机的单位向量（沿 c 深度越大越靠近相机）
 *   f    相机视线方向（相机 -> 目标），f = -c
 *   right/up 屏幕坐标轴（单位向量）
 */
export function cameraBasis(yawDeg, pitchDeg) {
  const yaw = (yawDeg * Math.PI) / 180;
  const pitch = (clamp(pitchDeg, -89.5, 89.5) * Math.PI) / 180;
  const cy = Math.cos(yaw);
  const sy = Math.sin(yaw);
  const cp = Math.cos(pitch);
  const sp = Math.sin(pitch);

  const c = [sy * cp, sp, cy * cp];
  const f = [-c[0], -c[1], -c[2]];

  // right = normalize(cross(f, worldUp))；俯视/仰视退化时换备用上方向。
  let right = cross(f, [0, 1, 0]);
  if (Math.hypot(right[0], right[1], right[2]) < 1e-10) {
    right = cross(f, [0, 0, 1]);
  }
  right = normalize(right);
  const up = normalize(cross(right, f));
  return { c, f, right, up };
}

/** 把世界点投影到相机坐标：(屏幕 x, 屏幕 y(向上), 朝向相机的深度)。 */
export function projectToCamera(p, cam, target) {
  const dx = p[0] - target[0];
  const dy = p[1] - target[1];
  const dz = p[2] - target[2];
  return [
    dx * cam.right[0] + dy * cam.right[1] + dz * cam.right[2],
    dx * cam.up[0] + dy * cam.up[1] + dz * cam.up[2],
    dx * cam.c[0] + dy * cam.c[1] + dz * cam.c[2],
  ];
}

export const degToRad = (d) => (d * Math.PI) / 180;
export const radToDeg = (r) => (r * 180) / Math.PI;
