// 样张生成：方向连续的立方体贴图（颜色是方向的平滑函数，跨面天然连续）。
// 方向标记（面名、箭头、邻面标注）由浏览器端在画布上叠加，只画在中央区域，
// 不影响边缘与角的接缝比较。
import { FACES, faceUVToDir } from './cube.js';

export function directionColor(d) {
  const [x, y, z] = d;
  const r = 128 + 110 * Math.sin(2.1 * x + 1.3 * y + 0.7);
  const g = 128 + 110 * Math.sin(1.7 * y + 2.3 * z + 2.1);
  const b = 128 + 110 * Math.sin(2.9 * z + 1.1 * x + 4.0);
  const clamp = (v) => Math.max(0, Math.min(255, Math.round(v)));
  return [clamp(r), clamp(g), clamp(b)];
}

// 生成六个面的 RGBA 数据（旋转 0 的基准朝向，图像空间即面空间）。
export function generateFaces(n) {
  const out = {};
  for (const face of FACES) {
    const data = new Uint8ClampedArray(n * n * 4);
    for (let y = 0; y < n; y += 1) {
      for (let x = 0; x < n; x += 1) {
        const dir = faceUVToDir(face, (x + 0.5) / n, (y + 0.5) / n);
        const [r, g, b] = directionColor(dir);
        const i = (y * n + x) * 4;
        data[i] = r;
        data[i + 1] = g;
        data[i + 2] = b;
        data[i + 3] = 255;
      }
    }
    out[face] = data;
  }
  return out;
}
