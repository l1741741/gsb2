// 轨道相机 + 透视投影 + 屏幕射线（纯函数，Node 与浏览器共用）。
// 坐标约定：z 轴向上；yaw=0、pitch=0 时相机位于目标的 +Y 方向。

import { clamp, deg2rad } from './math.js';

export function createCamera(overrides = {}) {
  return {
    target: [0, 0, 0],
    yaw: 0.75,
    pitch: 0.42,
    distance: 120,
    fovDeg: 42,
    ...overrides,
  };
}

export function cameraEye(cam) {
  const cp = Math.cos(cam.pitch);
  const sp = Math.sin(cam.pitch);
  return [
    cam.target[0] + cam.distance * cp * Math.sin(cam.yaw),
    cam.target[1] + cam.distance * cp * Math.cos(cam.yaw),
    cam.target[2] + cam.distance * sp,
  ];
}

// 返回 eye / forward（视线方向）/ right（屏幕右）/ up（屏幕上）。
export function cameraBasis(cam) {
  const eye = cameraEye(cam);
  let fx = cam.target[0] - eye[0];
  let fy = cam.target[1] - eye[1];
  let fz = cam.target[2] - eye[2];
  const fl = Math.hypot(fx, fy, fz) || 1;
  fx /= fl; fy /= fl; fz /= fl;
  const forward = [fx, fy, fz];

  // worldUp = (0,0,1)；pitch 限制避免与视线平行。
  let rx = fy * 1 - fz * 0; // cross(forward, worldUp)
  let ry = fz * 0 - fx * 1;
  let rz = fx * 0 - fy * 0;
  const rl = Math.hypot(rx, ry, rz) || 1;
  const right = [rx / rl, ry / rl, rz / rl];

  // up = cross(right, forward)
  const up = [
    right[1] * forward[2] - right[2] * forward[1],
    right[2] * forward[0] - right[0] * forward[2],
    right[0] * forward[1] - right[1] * forward[0],
  ];
  return { eye, forward, right, up };
}

// 像素比例尺：相机空间深度 1 单位对应的像素数（y 方向）。
export function pixelScale(cam, height) {
  return height / (2 * Math.tan(deg2rad(cam.fovDeg) / 2));
}

// 世界点 -> 屏幕像素；点在相机后方时返回 null。
export function projectPoint(cam, p, width, height) {
  const { eye, forward, right, up } = cameraBasis(cam);
  const vx = p[0] - eye[0];
  const vy = p[1] - eye[1];
  const vz = p[2] - eye[2];
  const zc = vx * forward[0] + vy * forward[1] + vz * forward[2];
  if (zc <= 1e-6) return null;
  const xc = vx * right[0] + vy * right[1] + vz * right[2];
  const yc = vx * up[0] + vy * up[1] + vz * up[2];
  const scale = pixelScale(cam, height);
  const sx = width / 2 + (xc / zc) * scale;
  const sy = height / 2 - (yc / zc) * scale;
  return { x: sx, y: sy, depth: zc };
}

// 屏幕像素 -> 世界射线 { origin, dir（单位） }。
export function screenRay(cam, sx, sy, width, height) {
  const { eye, forward, right, up } = cameraBasis(cam);
  const scale = pixelScale(cam, height);
  const kx = (sx - width / 2) / scale;
  const ky = (height / 2 - sy) / scale;
  const dir = [
    forward[0] + right[0] * kx + up[0] * ky,
    forward[1] + right[1] * kx + up[1] * ky,
    forward[2] + right[2] * kx + up[2] * ky,
  ];
  const dl = Math.hypot(dir[0], dir[1], dir[2]) || 1;
  return { origin: eye, dir: [dir[0] / dl, dir[1] / dl, dir[2] / dl] };
}

// 根据模型包围球取景，使整个模型进入视口。
export function frameCamera(cam, model, width, height, margin = 1.25) {
  const b = model.bounds;
  cam.target = [...b.center];
  const radius = Math.max(b.diag / 2, 1e-6);
  const tanHalf = Math.tan(deg2rad(cam.fovDeg) / 2);
  const aspect = width / Math.max(height, 1);
  const fitTan = tanHalf * Math.min(1, aspect);
  cam.distance = (radius / fitTan) * margin;
  cam.pitch = clamp(cam.pitch ?? 0.42, -1.45, 1.45);
  return cam;
}

export function panCamera(cam, dxPixels, dyPixels, width, height) {
  const { right, up } = cameraBasis(cam);
  const upp = cam.distance / pixelScale(cam, height); // 每像素世界单位
  cam.target[0] += -right[0] * dxPixels * upp + up[0] * dyPixels * upp;
  cam.target[1] += -right[1] * dxPixels * upp + up[1] * dyPixels * upp;
  cam.target[2] += -right[2] * dxPixels * upp + up[2] * dyPixels * upp;
}
