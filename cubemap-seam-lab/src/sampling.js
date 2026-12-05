// 方向采样器：最近邻、面内双线性（边缘钳制，即“原采样”）、跨面双线性插值。
// 跨面版把越出 [0,1] 的双线性采样点经三维方向重新投影到相邻面，
// 因此旋转视角经过边和角时不会拖出面内边缘的色带。
import {
  dirToFaceUV, faceUVToDir, faceUVToImageUV,
} from './cube.js';

export const SAMPLER_MODES = ['nearest', 'bilinear-clamp', 'bilinear-cross'];

export function createSampler(faceData, n, rotations = {}, mode = 'bilinear-cross') {
  if (!SAMPLER_MODES.includes(mode)) {
    throw new TypeError(`unknown sampler mode: ${mode}`);
  }
  const read = (face, x, y) => {
    const cx = x < 0 ? 0 : x > n - 1 ? n - 1 : x;
    const cy = y < 0 ? 0 : y > n - 1 ? n - 1 : y;
    const i = (cy * n + cx) * 4;
    const d = faceData[face];
    return [d[i], d[i + 1], d[i + 2]];
  };
  const readFaceUV = (face, s, t) => {
    const [si, ti] = faceUVToImageUV(s, t, rotations[face] || 0);
    return read(face, Math.min(n - 1, Math.floor(si * n)), Math.min(n - 1, Math.floor(ti * n)));
  };
  // 面纹素空间（可越界）的单点采样；越界时经三维方向跨面重投影。
  const tap = (face, fi, fj, clamp) => {
    let i = fi;
    let j = fj;
    if (clamp) {
      i = Math.max(0, Math.min(n - 1, i));
      j = Math.max(0, Math.min(n - 1, j));
    }
    if (i >= 0 && i <= n - 1 && j >= 0 && j <= n - 1) {
      return readFaceUV(face, (i + 0.5) / n, (j + 0.5) / n);
    }
    const dir = faceUVToDir(face, (i + 0.5) / n, (j + 0.5) / n);
    const proj = dirToFaceUV(dir);
    return readFaceUV(proj.face, proj.s, proj.t);
  };
  return (dir) => {
    const { face, s, t } = dirToFaceUV(dir);
    if (mode === 'nearest') {
      return readFaceUV(face, s, t);
    }
    const clamp = mode === 'bilinear-clamp';
    const fs = s * n - 0.5;
    const ft = t * n - 0.5;
    const i0 = Math.floor(fs);
    const j0 = Math.floor(ft);
    const fx = fs - i0;
    const fy = ft - j0;
    const c00 = tap(face, i0, j0, clamp);
    const c10 = tap(face, i0 + 1, j0, clamp);
    const c01 = tap(face, i0, j0 + 1, clamp);
    const c11 = tap(face, i0 + 1, j0 + 1, clamp);
    const out = [0, 0, 0];
    for (let c = 0; c < 3; c += 1) {
      const top = c00[c] * (1 - fx) + c10[c] * fx;
      const bottom = c01[c] * (1 - fx) + c11[c] * fx;
      out[c] = top * (1 - fy) + bottom * fy;
    }
    return out;
  };
}
