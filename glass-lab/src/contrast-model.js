// 纯 CPU 参考模型：在标准图案像素空间复现玻璃着色器的
// 「黄金螺旋高斯加权采样 + 乳白散射混合」，并使用与 metrics.js 相同的
// 单元补丁 / Michelson 定义。它不模拟 GPU 纹理过滤与三维场景环绕，
// 因此数值与浏览器实测会有小差异，但材料档位的排序与分离趋势可独立复现。

import {
  MATERIALS, DEVICE_PROFILES, PATTERN, profileBuffer, measureLayout, MEASURE_PATCH,
} from './spec.js';
import { renderPatternPixels } from './pattern-data.js';
import { lumaByte, michelson } from './metrics.js';

const GOLDEN_ANGLE = 2.399963229728653;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

function sampleBilinear(img, x, y) {
  const W = img.width, H = img.height, d = img.data;
  x = clamp(x, 0, W - 1.001);
  y = clamp(y, 0, H - 1.001);
  const x0 = Math.floor(x), y0 = Math.floor(y);
  const fx = x - x0, fy = y - y0;
  const i00 = (y0 * W + x0) * 4;
  const i10 = i00 + 4;
  const i01 = ((y0 + 1) * W + x0) * 4;
  const i11 = i01 + 4;
  const out = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    const top = d[i00 + c] * (1 - fx) + d[i10 + c] * fx;
    const bot = d[i01 + c] * (1 - fx) + d[i11 + c] * fx;
    out[c] = top * (1 - fy) + bot * fy;
  }
  return out;
}

// 对图案坐标 (px,py)（左上角原点）执行一次玻璃采样，返回 0..255 RGB
function glassSample(img, px, py, mat, radiusPat) {
  if (mat.kind === 'none' || mat.taps === 0 || radiusPat <= 0.05) {
    const c = sampleBilinear(img, px, py);
    return applyComposite(c, mat);
  }
  const sigma = Math.max(radiusPat * mat.sigmaFactor, 0.75);
  let r = 0, g = 0, b = 0, wsum = 0;
  for (let i = 0; i < mat.taps; i++) {
    const fi = i;
    const angle = fi * GOLDEN_ANGLE;
    const rr = Math.sqrt((fi + 0.5) / mat.taps);
    const dx = Math.cos(angle) * rr * radiusPat;
    const dy = Math.sin(angle) * rr * radiusPat;
    const dist = rr * radiusPat;
    const w = Math.exp(-(dist * dist) / (2 * sigma * sigma));
    const c = sampleBilinear(img, px + dx, py + dy);
    r += c[0] * w; g += c[1] * w; b += c[2] * w;
    wsum += w;
  }
  const c = [r / wsum, g / wsum, b / wsum];
  return applyComposite(c, mat);
}

function applyComposite(c, mat) {
  const tr = [c[0] * mat.tint[0], c[1] * mat.tint[1], c[2] * mat.tint[2]];
  const s = mat.scatter;
  return [
    tr[0] * (1 - s) + mat.milk[0] * 255 * s,
    tr[1] * (1 - s) + mat.milk[1] * 255 * s,
    tr[2] * (1 - s) + mat.milk[2] * 255 * s,
  ];
}

// 计算单个 profile × material 的棋盘对比度（与浏览器同一指标）
export function simulateOne(profile, material, img = renderPatternPixels()) {
  const { w, h } = profileBuffer(profile);
  const layout = measureLayout(w, h);
  const k = layout.pxPerPatternPixel; // 图案像素 → 设备像素
  const radiusDevice = material.radiusCss * profile.dpr;
  const radiusPat = radiusDevice / k;

  const ck = PATTERN.checker;
  // 与 metrics.js 相同的中央补丁口径（图案像素空间）
  const pr = Math.max(1.5, Math.min(ck.cellW, ck.cellH) * MEASURE_PATCH.checker);

  const cellLuma = [];
  for (let row = 0; row < ck.rows; row++) {
    for (let col = 0; col < ck.cols; col++) {
      const cx = ck.x + (col + 0.5) * ck.cellW;
      const cy = ck.y + (row + 0.5) * ck.cellH;
      let lr = 0, lg = 0, lb = 0, n = 0;
      for (let dy = -pr; dy <= pr; dy += 2) {
        for (let dx = -pr; dx <= pr; dx += 2) {
          const c = glassSample(img, cx + dx, cy + dy, material, radiusPat);
          lr += c[0]; lg += c[1]; lb += c[2]; n++;
        }
      }
      cellLuma.push(lumaByte(lr / n, lg / n, lb / n));
    }
  }
  const pairs = [];
  for (let row = 0; row < ck.rows; row++) {
    for (let col = 0; col < ck.cols - 1; col++) {
      pairs.push(michelson(cellLuma[row * ck.cols + col], cellLuma[row * ck.cols + col + 1]));
    }
  }
  const bw = pairs.reduce((s, x) => s + x, 0) / pairs.length;
  return {
    profileId: profile.id,
    materialId: material.id,
    bw,
    radiusPat,
    radiusDevice,
    checkerCellDevicePx: ck.cellW * k,
  };
}

export function simulateMatrix({ profiles = DEVICE_PROFILES, materials = MATERIALS } = {}) {
  const img = renderPatternPixels();
  const rows = [];
  for (const profile of profiles) {
    for (const material of materials) {
      rows.push(simulateOne(profile, material, img));
    }
  }
  return rows;
}

// 便捷：按 profile 分组的 bw 矩阵（材料顺序为列）
export function matrixTable(rows) {
  const profiles = [...new Set(rows.map((r) => r.profileId))];
  const materials = [...new Set(rows.map((r) => r.materialId))];
  const table = {};
  for (const p of profiles) {
    table[p] = {};
    for (const m of materials) {
      table[p][m] = rows.find((r) => r.profileId === p && r.materialId === m).bw;
    }
  }
  return { profiles, materials, table };
}
