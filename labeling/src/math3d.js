// 纯函数三维数学：向量、矩阵、相机与投影。
// 约定：右手坐标系，+Z 朝向默认相机；相机看向原点。
// 所有函数均无副作用，可直接在 Node 与浏览器中使用。

export const EPSILON = 1e-6;

export function vec3(x = 0, y = 0, z = 0) {
  return { x, y, z };
}

export function add(a, b) {
  return { x: a.x + b.x, y: a.y + b.y, z: a.z + b.z };
}

export function sub(a, b) {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z };
}

export function scale(a, s) {
  return { x: a.x * s, y: a.y * s, z: a.z * s };
}

export function dot(a, b) {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}

export function cross(a, b) {
  return {
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  };
}

export function length(a) {
  return Math.hypot(a.x, a.y, a.z);
}

export function normalize(a) {
  const len = length(a);
  if (len < EPSILON) return { x: 0, y: 0, z: 0 };
  return scale(a, 1 / len);
}

// 绕任意过原点的单位轴旋转（Rodrigues 公式）。
export function rotateAxis(p, axis, angle) {
  const k = normalize(axis);
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  return add(
    add(scale(p, c), scale(cross(k, p), s)),
    scale(k, dot(k, p) * (1 - c)),
  );
}

// 绕通过 pivot 点的轴旋转。
export function rotateAround(p, pivot, axis, angle) {
  return add(rotateAxis(sub(p, pivot), axis, angle), pivot);
}

// 行主序 4x4 矩阵的乘法（a * b）。
export function multiplyMat4(a, b) {
  const out = new Array(16).fill(0);
  for (let row = 0; row < 4; row += 1) {
    for (let col = 0; col < 4; col += 1) {
      let sum = 0;
      for (let k = 0; k < 4; k += 1) {
        sum += a[row * 4 + k] * b[k * 4 + col];
      }
      out[row * 4 + col] = sum;
    }
  }
  return out;
}

export function transformPoint4(m, p) {
  const x = m[0] * p.x + m[1] * p.y + m[2] * p.z + m[3];
  const y = m[4] * p.x + m[5] * p.y + m[6] * p.z + m[7];
  const z = m[12] * p.x + m[13] * p.y + m[14] * p.z + m[15];
  return { x, y, z };
}

// 由球坐标（方位角 yaw、俯仰角 pitch、距离 distance）构建相机。
// 返回视点、视线方向以及相机局部基。
export function createCamera(yaw, pitch, distance) {
  const eye = {
    x: distance * Math.cos(pitch) * Math.sin(yaw),
    y: distance * Math.sin(pitch),
    z: distance * Math.cos(pitch) * Math.cos(yaw),
  };
  const forward = normalize(scale(eye, -1));
  const worldUp = { x: 0, y: 1, z: 0 };
  const right = normalize(cross(forward, worldUp));
  const up = cross(right, forward);
  // 规范化 -0，避免深比较与序列化时出现符号零。
  const clean = (v) => (Object.is(v, -0) ? 0 : v);
  return {
    eye: { x: clean(eye.x), y: clean(eye.y), z: clean(eye.z) },
    forward: { x: clean(forward.x), y: clean(forward.y), z: clean(forward.z) },
    right: { x: clean(right.x), y: clean(right.y), z: clean(right.z) },
    up: { x: clean(up.x), y: clean(up.y), z: clean(up.z) },
    distance,
  };
}

// 世界坐标 -> 相机坐标。
export function toCameraSpace(p, camera) {
  const v = sub(p, camera.eye);
  return {
    x: dot(v, camera.right),
    y: dot(v, camera.up),
    z: dot(v, camera.forward),
  };
}

// 透视投影：相机坐标 -> NDC（x/y 归一化，保留相机空间深度）。
export function projectPerspective(c, aspect, fovY, near = 0.1, far = 1000) {
  const f = 1 / Math.tan(fovY / 2);
  const x = (f * c.x) / (aspect * c.z);
  const y = (f * c.y) / c.z;
  // 标准 OpenGL 深度，用于深度排序与裁剪。
  const z = (far + near) / (far - near) - (2 * far * near) / ((far - near) * c.z);
  return { ndcX: x, ndcY: y, ndcZ: z, depth: c.z };
}

// 正交投影：相机坐标 -> NDC。halfHeight 为视口半高（世界单位）。
export function projectOrthographic(c, aspect, halfHeight) {
  return {
    ndcX: c.x / (halfHeight * aspect),
    ndcY: c.y / halfHeight,
    ndcZ: c.z,
    depth: c.z,
  };
}

export function toScreen(ndc, width, height) {
  return {
    x: (ndc.ndcX * 0.5 + 0.5) * width,
    y: (1 - (ndc.ndcY * 0.5 + 0.5)) * height,
    depth: ndc.depth,
  };
}

// 点是否完整落在视口矩形内（带像素边距）。
export function isOnScreen(ndc, margin = 0) {
  return (
    ndc.ndcX >= -1 - margin &&
    ndc.ndcX <= 1 + margin &&
    ndc.ndcY >= -1 - margin &&
    ndc.ndcY <= 1 + margin
  );
}

// 从相机出发、穿过屏幕像素的射线。
// 透视：origin 为视点；正交：origin 为过屏幕点且平行视线的射线起点。
export function pickRay(screenX, screenY, width, height, camera, mode, options) {
  const nx = (screenX / width) * 2 - 1;
  const ny = 1 - (screenY / height) * 2;
  if (mode === 'orthographic') {
    const { aspect, halfHeight } = options;
    const camX = nx * halfHeight * aspect;
    const camY = ny * halfHeight;
    const origin = add(
      camera.eye,
      add(scale(camera.right, camX), scale(camera.up, camY)),
    );
    return { origin, direction: camera.forward };
  }
  const { aspect, fovY } = options;
  const f = Math.tan(fovY / 2);
  const camX = nx * f * aspect;
  const camY = ny * f;
  const direction = normalize(
    add(camera.forward, add(scale(camera.right, camX), scale(camera.up, camY))),
  );
  return { origin: camera.eye, direction };
}
