// 零依赖软件三角光栅器：输出 ImageData（浏览器）或普通像素缓冲（Node 测试）。
// 同时写颜色缓冲与面 ID 缓冲，供“点一个面”拾取；向量箭头与硬边叠加在 overlay.js。
import { dot, normalize } from './vec3.js';
import { FACE_KIND_DEGENERATE } from './mesh.js';
import { lambert, brightnessToRGB } from './lighting.js';

const NEAR = 0.05;

export class OrbitCamera {
  constructor(target, distance, yawDeg = 35, pitchDeg = 25, fovDeg = 45) {
    this.target = [...target];
    this.distance = distance;
    this.yawDeg = yawDeg;
    this.pitchDeg = pitchDeg;
    this.fovDeg = fovDeg;
  }

  basis() {
    const yaw = (this.yawDeg * Math.PI) / 180;
    const pitch = (this.pitchDeg * Math.PI) / 180;
    const cp = Math.cos(pitch);
    const eyeOffset = [
      this.distance * cp * Math.sin(yaw),
      this.distance * Math.sin(pitch),
      this.distance * cp * Math.cos(yaw),
    ];
    const eye = [
      this.target[0] + eyeOffset[0],
      this.target[1] + eyeOffset[1],
      this.target[2] + eyeOffset[2],
    ];
    const forward = normalize([-eyeOffset[0], -eyeOffset[1], -eyeOffset[2]]);
    const worldUp = [0, 1, 0];
    const right = normalize(cross3(forward, worldUp)) ?? [1, 0, 0];
    const up = cross3(right, forward);
    return { eye, forward, right, up };
  }

  // 世界坐标 -> 相机空间。
  toCamera(point, basis) {
    const rel = [
      point[0] - basis.eye[0],
      point[1] - basis.eye[1],
      point[2] - basis.eye[2],
    ];
    return [
      dot(rel, basis.right),
      dot(rel, basis.up),
      dot(rel, basis.forward),
    ];
  }
}

function cross3(a, b) {
  const v = [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
  return normalize(v);
}

export function fitCamera(mesh, width, height) {
  const points = mesh.positions;
  const mins = [Infinity, Infinity, Infinity];
  const maxs = [-Infinity, -Infinity, -Infinity];
  for (const p of points) {
    for (let i = 0; i < 3; i++) {
      mins[i] = Math.min(mins[i], p[i]);
      maxs[i] = Math.max(maxs[i], p[i]);
    }
  }
  const center = mins.map((m, i) => (m + maxs[i]) / 2);
  const radius = Math.max(
    1e-6,
    Math.hypot(maxs[0] - mins[0], maxs[1] - mins[1], maxs[2] - mins[2]) / 2,
  );
  const fov = 45 * (Math.PI / 180);
  const aspect = width / Math.max(1, height);
  const distance = (radius / Math.sin(fov / 2)) / Math.min(1, aspect) * 1.15;
  return new OrbitCamera(center, distance);
}

// 离屏像素缓冲；Node 下没有 ImageData，用等价的 Uint8ClampedArray。
export class FrameBuffer {
  constructor(width, height) {
    this.width = width;
    this.height = height;
    if (typeof ImageData !== 'undefined') {
      this.image = new ImageData(width, height);
    } else {
      this.image = { data: new Uint8ClampedArray(width * height * 4), width, height };
    }
    this.ids = new Int32Array(width * height).fill(-1);
    this.depth = new Float64Array(width * height).fill(Infinity);
  }

  clear(rgb = [16, 22, 30]) {
    const d = this.image.data;
    for (let i = 0; i < this.width * this.height; i++) {
      d[i * 4] = rgb[0];
      d[i * 4 + 1] = rgb[1];
      d[i * 4 + 2] = rgb[2];
      d[i * 4 + 3] = 255;
    }
    this.ids.fill(-1);
    this.depth.fill(Infinity);
  }

  pick(x, y) {
    const ix = Math.round(x);
    const iy = Math.round(y);
    if (ix < 0 || iy < 0 || ix >= this.width || iy >= this.height) return -1;
    return this.ids[iy * this.width + ix];
  }
}

export const SHADE_FLAT = 'flat';
export const SHADE_CORNER = 'corner';

export class SoftwareRenderer {
  constructor(width, height) {
    this.width = width;
    this.height = height;
    this.buffer = new FrameBuffer(width, height);
    this.camera = null;
    this.lightDir = normalize([-0.4, 0.7, 0.6]);
    this.shadeMode = SHADE_FLAT;
    this.ambient = 0.15;
    this.fovDeg = 45;
    this.cullBackFaces = false;
    this.showDegenerateWire = true;
  }

  project(cameraPoint) {
    const f = 1 / Math.tan((this.fovDeg * Math.PI / 180) / 2);
    const aspect = this.width / this.height;
    const z = cameraPoint[2];
    const sx = (cameraPoint[0] * f / aspect / z + 1) * 0.5 * this.width;
    const sy = (1 - cameraPoint[1] * f / z) * 0.5 * this.height;
    return { x: sx, y: sy, z };
  }

  rasterize(mesh, camera) {
    this.camera = camera;
    this.buffer.clear();
    const basis = camera.basis();
    const projected = mesh.positions.map((p) => {
      const cam = camera.toCamera(p, basis);
      return cam[2] <= NEAR ? null : this.project(cam);
    });

    for (const face of mesh.faces) {
      if (face.kind === FACE_KIND_DEGENERATE) continue;
      const [i0, i1, i2] = face.indices;
      const p0 = projected[i0];
      const p1 = projected[i1];
      const p2 = projected[i2];
      if (!p0 || !p1 || !p2) continue;

      // 背剔可选，默认关闭以便从任何角度检查。
      const crossZ = (p1.x - p0.x) * (p2.y - p0.y) - (p1.y - p0.y) * (p2.x - p0.x);
      if (this.cullBackFaces && crossZ <= 0) continue;

      if (this.shadeMode === SHADE_FLAT) {
        const brightness = lambert(face.normal, this.lightDir, this.ambient);
        this.fillTriangle(p0, p1, p2, face.faceIndex, () => brightnessToRGB(brightness), null);
      } else {
        const n0 = face.corners[0].normal ?? face.normal;
        const n1 = face.corners[1].normal ?? face.normal;
        const n2 = face.corners[2].normal ?? face.normal;
        this.fillTriangle(p0, p1, p2, face.faceIndex, (l0, l1, l2) => {
          const n = normalize([
            n0[0] * l0 + n1[0] * l1 + n2[0] * l2,
            n0[1] * l0 + n1[1] * l1 + n2[1] * l2,
            n0[2] * l0 + n1[2] * l1 + n2[2] * l2,
          ]) ?? face.normal;
          return brightnessToRGB(lambert(n, this.lightDir, this.ambient));
        }, [n0, n1, n2]);
      }
    }
    return this.buffer;
  }

  // 重心坐标填充 + z-buffer + ID 写入。
  fillTriangle(p0, p1, p2, faceIndex, colorFn) {
    const minX = Math.max(0, Math.floor(Math.min(p0.x, p1.x, p2.x)));
    const maxX = Math.min(this.width - 1, Math.ceil(Math.max(p0.x, p1.x, p2.x)));
    const minY = Math.max(0, Math.floor(Math.min(p0.y, p1.y, p2.y)));
    const maxY = Math.min(this.height - 1, Math.ceil(Math.max(p0.y, p1.y, p2.y)));
    const denom = (p1.y - p2.y) * (p0.x - p2.x) + (p2.x - p1.x) * (p0.y - p2.y);
    if (Math.abs(denom) < 1e-12) return;

    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        const px = x + 0.5;
        const py = y + 0.5;
        const l0 = ((p1.y - p2.y) * (px - p2.x) + (p2.x - p1.x) * (py - p2.y)) / denom;
        const l1 = ((p2.y - p0.y) * (px - p2.x) + (p0.x - p2.x) * (py - p2.y)) / denom;
        const l2 = 1 - l0 - l1;
        if (l0 < 0 || l1 < 0 || l2 < 0) continue;
        const z = l0 * p0.z + l1 * p1.z + l2 * p2.z;
        const idx = y * this.width + x;
        if (z >= this.buffer.depth[idx]) continue;
        const [r, g, b] = colorFn(l0, l1, l2);
        const data = this.buffer.image.data;
        data[idx * 4] = r;
        data[idx * 4 + 1] = g;
        data[idx * 4 + 2] = b;
        data[idx * 4 + 3] = 255;
        this.buffer.depth[idx] = z;
        this.buffer.ids[idx] = faceIndex;
      }
    }
  }

  // 世界点投影到屏幕，供叠加层绘制箭头/拾取边。
  projectWorld(point, camera) {
    const basis = camera.basis();
    const cam = camera.toCamera(point, basis);
    if (cam[2] <= NEAR) return null;
    return this.project(cam);
  }
}
