// 轻量向量 / 4x4 矩阵 / 相机光线工具。矩阵一律为列主序 number[16]（与 WebGL 一致）。
import type { CameraState, Ray, Vec3 } from './types.js';

export const v3 = {
  add(a: Vec3, b: Vec3): Vec3 {
    return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
  },
  sub(a: Vec3, b: Vec3): Vec3 {
    return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  },
  scale(a: Vec3, s: number): Vec3 {
    return [a[0] * s, a[1] * s, a[2] * s];
  },
  dot(a: Vec3, b: Vec3): number {
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  },
  cross(a: Vec3, b: Vec3): Vec3 {
    return [
      a[1] * b[2] - a[2] * b[1],
      a[2] * b[0] - a[0] * b[2],
      a[0] * b[1] - a[1] * b[0],
    ];
  },
  length(a: Vec3): number {
    return Math.hypot(a[0], a[1], a[2]);
  },
  normalize(a: Vec3): Vec3 {
    const l = Math.hypot(a[0], a[1], a[2]);
    if (l < 1e-12) return [0, 0, 0];
    return [a[0] / l, a[1] / l, a[2] / l];
  },
  clone(a: Vec3): Vec3 {
    return [a[0], a[1], a[2]];
  },
};

export function degToRad(d: number): number {
  return (d * Math.PI) / 180;
}

/** 矩阵乘法 a*b（列向量约定）。 */
export function mat4Multiply(a: number[], b: number[]): number[] {
  const out = new Array<number>(16);
  for (let col = 0; col < 4; col++) {
    for (let row = 0; row < 4; row++) {
      out[col * 4 + row] =
        a[0 * 4 + row] * b[col * 4 + 0] +
        a[1 * 4 + row] * b[col * 4 + 1] +
        a[2 * 4 + row] * b[col * 4 + 2] +
        a[3 * 4 + row] * b[col * 4 + 3];
    }
  }
  return out;
}

export function mat4Translation(t: Vec3): number[] {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, t[0], t[1], t[2], 1];
}

export function mat4Scale(s: Vec3): number[] {
  return [s[0], 0, 0, 0, 0, s[1], 0, 0, 0, 0, s[2], 0, 0, 0, 0, 1];
}

/** 绕 X 轴旋转（角度制），列主序。 */
export function mat4RotationX(deg: number): number[] {
  const c = Math.cos(degToRad(deg));
  const s = Math.sin(degToRad(deg));
  return [1, 0, 0, 0, 0, c, s, 0, 0, -s, c, 0, 0, 0, 0, 1];
}

/** 绕 Y 轴旋转（角度制），列主序。 */
export function mat4RotationY(deg: number): number[] {
  const c = Math.cos(degToRad(deg));
  const s = Math.sin(degToRad(deg));
  return [c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, 0, 0, 0, 1];
}

/** 绕 Z 轴旋转（角度制），列主序。 */
export function mat4RotationZ(deg: number): number[] {
  const c = Math.cos(degToRad(deg));
  const s = Math.sin(degToRad(deg));
  return [c, s, 0, 0, -s, c, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
}

/**
 * 实例 TRS 矩阵。欧拉角顺序 Y→X→Z，即 M = T · Ry · Rx · Rz
 * （向量先受 Z 旋转，再 X，再 Y）。
 */
export function composeInstanceMatrix(
  position: Vec3,
  rotationDeg: Vec3,
  scale: Vec3,
): number[] {
  const r = mat4Multiply(
    mat4RotationY(rotationDeg[1]),
    mat4Multiply(mat4RotationX(rotationDeg[0]), mat4RotationZ(rotationDeg[2])),
  );
  const rs = mat4Multiply(r, mat4Scale(scale));
  return mat4Multiply(mat4Translation(position), rs);
}

/** 用列主序矩阵变换点（含平移）。 */
export function transformPoint(m: number[], p: Vec3): Vec3 {
  const x = p[0];
  const y = p[1];
  const z = p[2];
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14],
  ];
}

export interface CameraBasis {
  eye: Vec3;
  forward: Vec3;
  right: Vec3;
  up: Vec3;
  /** 垂直方向半视场角的正切（透视）。 */
  tanHalfFov: number;
}

/**
 * 由轨道相机状态求相机基。
 * yaw=0、pitch=0 时眼睛位于 target 的 +Z 方向，朝 -Z 看，up=+Y。
 */
export function cameraBasis(cam: CameraState): CameraBasis {
  const yaw = degToRad(cam.yawDeg);
  const pitch = degToRad(Math.max(-89.9, Math.min(89.9, cam.pitchDeg)));
  const cp = Math.cos(pitch);
  const offset: Vec3 = [
    cam.distance * cp * Math.sin(yaw),
    cam.distance * Math.sin(pitch),
    cam.distance * cp * Math.cos(yaw),
  ];
  const eye = v3.add(cam.target, offset);
  const forward = v3.normalize(v3.sub(cam.target, eye));
  const worldUp: Vec3 = [0, 1, 0];
  const right = v3.normalize(v3.cross(forward, worldUp));
  const up = v3.cross(right, forward);
  return {
    eye,
    forward,
    right,
    up: v3.normalize(up),
    tanHalfFov: Math.tan(degToRad(cam.fovDeg / 2)),
  };
}

/**
 * 生成缓冲像素 (px,py) 中心对应的相机射线。
 * px 向右、py 向下，坐标为整数像素索引；内部取像素中心 +0.5。
 * 射线与光栅化使用完全相同的映射，保证拾取与画面一致。
 */
export function rayForPixel(
  cam: CameraState,
  width: number,
  height: number,
  px: number,
  py: number,
): Ray {
  const b = cameraBasis(cam);
  const aspect = width / height;
  const ndcX = (2 * (px + 0.5)) / width - 1; // -1..1，右为正
  const ndcY = 1 - (2 * (py + 0.5)) / height; // -1..1，上为正
  if (cam.mode === 'perspective') {
    const sx = ndcX * b.tanHalfFov * aspect;
    const sy = ndcY * b.tanHalfFov;
    const dir = v3.normalize(
      v3.add(b.forward, v3.add(v3.scale(b.right, sx), v3.scale(b.up, sy))),
    );
    return { origin: b.eye, dir };
  }
  const halfH = cam.orthoHeight / 2;
  const halfW = halfH * aspect;
  const origin = v3.add(
    b.eye,
    v3.add(v3.scale(b.right, ndcX * halfW), v3.scale(b.up, ndcY * halfH)),
  );
  return { origin, dir: b.forward };
}

/** 把世界点投影到缓冲像素坐标（供 UI 标注/测试使用）。 */
export function projectPoint(
  cam: CameraState,
  width: number,
  height: number,
  p: Vec3,
): { x: number; y: number; depth: number; visible: boolean } {
  const b = cameraBasis(cam);
  const rel = v3.sub(p, b.eye);
  const depth = v3.dot(rel, b.forward);
  let nx: number;
  let ny: number;
  if (cam.mode === 'perspective') {
    if (depth <= 1e-6) return { x: 0, y: 0, depth, visible: false };
    const sx = v3.dot(rel, b.right) / (depth * b.tanHalfFov * (width / height));
    const sy = v3.dot(rel, b.up) / (depth * b.tanHalfFov);
    nx = sx;
    ny = sy;
  } else {
    const halfH = cam.orthoHeight / 2;
    nx = v3.dot(rel, b.right) / (halfH * (width / height));
    ny = v3.dot(rel, b.up) / halfH;
  }
  return {
    x: ((nx + 1) / 2) * width,
    y: ((1 - ny) / 2) * height,
    depth,
    visible: depth > 0 && nx >= -1.2 && nx <= 1.2 && ny >= -1.2 && ny <= 1.2,
  };
}

/** FNV-1a 32 位哈希，用于重排前后像素一致性比对。 */
export function fnv1a(bytes: ArrayLike<number>): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i];
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}
