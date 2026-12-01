// 校正渲染与有效区域（掩膜）。
//
// 渲染采用反向采样约定：对每个输出像素求规范坐标 (u,v)（可落在裁切子矩形内），
// 用网格 S(u,v) 得到源图坐标，双线性取源像素颜色。这样网格定义的是
// “输出 -> 源” 的采样映射，与求解器约束方向一致。
//
// 掩膜三级语义（导出 valid-mask.png 时按此着色）：
//   255 可信：距某条标注的目标规范线段 <= trustRadius 个网格单元；
//   128 推测：在约束框架内、由平滑网格插值得到（距约束 <= trustBand），
//             源像素真实存在但几何是外推/插值，UI 用琥珀色标出；
//     0 无效：S 落到源 PNG 范围之外（无真实来源），或所在网格单元折叠。
// 校正图 RGBA 中 level=0 的像素 alpha=0，绝不把无来源区域填成真实颜色。

import { createImage, bilinearSample } from './image.js';
import { sampleMesh, bilinearWeights } from './solve.js';
import { guideCanonicalSegment } from './guides.js';
import { distancePointToSegment, clamp } from './geometry.js';

export const MASK_TRUSTED = 255;
export const MASK_INTERPOLATED = 128;
export const MASK_INVALID = 0;

// 覆盖场使用独立的均匀规范网格（距离单位为规范分数），与变形网格的非均匀坐标解耦。
const COVERAGE_COLS = 72;
const COVERAGE_ROWS = 54;

/**
 * 在均匀规范网格节点上计算到任意标注目标线段的距离（规范分数单位）。
 * 返回 { cols, rows, data: Float64Array((cols+1)*(rows+1)) }。
 */
export function buildCoverage(guides) {
  const cols = COVERAGE_COLS;
  const rows = COVERAGE_ROWS;
  const data = new Float64Array((cols + 1) * (rows + 1));
  const segments = (guides ?? []).map(guideCanonicalSegment);
  for (let j = 0; j <= rows; j += 1) {
    const v = j / rows;
    for (let i = 0; i <= cols; i += 1) {
      const u = i / cols;
      let best = Infinity;
      for (const seg of segments) {
        const d = distancePointToSegment(u, v, seg.a.u, seg.a.v, seg.b.u, seg.b.v);
        if (d < best) best = d;
      }
      data[j * (cols + 1) + i] = Number.isFinite(best) ? best : Infinity;
    }
  }
  return { cols, rows, data };
}

function sampleCoverage(coverage, u, v) {
  if (!coverage) return 0;
  const weights = bilinearWeights(u, v, coverage.cols, coverage.rows);
  let d = 0;
  for (const { id, w } of weights) d += coverage.data[id] * w;
  return d;
}

/**
 * 渲染校正图与掩膜。
 * options: { width, height, cropRect: {u0,u1,v0,v1}|null,
 *            coverage: Float64Array|null, trustRadius, trustBand, cellFolded: Uint8Array|null }
 * 返回 { image: ImageBuffer(RGBA, 无效像素 alpha=0), mask: Uint8Array(W*H), stats }。
 */
export function renderWarp(source, mesh, options = {}) {
  const width = options.width ?? source.width;
  const height = options.height ?? source.height;
  const crop = options.cropRect ?? null;
  const trustRadius = options.trustRadius ?? 3;
  const trustBand = options.trustBand ?? 6;
  const coverage = options.coverage ?? null;
  const { cols, rows } = mesh;

  const cellFolded = options.cellFolded ?? null;
  const image = createImage(width, height, [0, 0, 0, 0]);
  const mask = new Uint8Array(width * height);
  const data = image.data;

  let trusted = 0;
  let interpolated = 0;
  let invalidSource = 0;
  let invalidFold = 0;

  for (let oy = 0; oy < height; oy += 1) {
    const fy = (oy + 0.5) / height;
    const v = crop ? crop.v0 + fy * (crop.v1 - crop.v0) : fy;
    for (let ox = 0; ox < width; ox += 1) {
      const fx = (ox + 0.5) / width;
      const u = crop ? crop.u0 + fx * (crop.u1 - crop.u0) : fx;
      const pixelIndex = oy * width + ox;

      const mapped = sampleMesh(mesh, u, v);
      if (cellFolded && cellFolded[mapped.cj * cols + mapped.ci]) {
        mask[pixelIndex] = MASK_INVALID;
        invalidFold += 1;
        continue;
      }
      // 坐标采用像素边缘约定：规范域 [0,1] 映射到源坐标 [0,W]/[0,H]，
      // 落在 [0,W] 内（含边缘）都可由双线性采样 clamp 到真实像素；
      // 只有超出图像坐标范围才是“无来源”。
      if (mapped.x < 0 || mapped.y < 0
        || mapped.x > source.width || mapped.y > source.height) {
        mask[pixelIndex] = MASK_INVALID;
        invalidSource += 1;
        continue;
      }

      let level = MASK_TRUSTED;
      if (coverage) {
        const d = sampleCoverage(coverage, u, v);
        if (d > trustBand) level = MASK_INVALID;
        else if (d > trustRadius) level = MASK_INTERPOLATED;
      }
      mask[pixelIndex] = level;
      if (level === MASK_TRUSTED) trusted += 1;
      else if (level === MASK_INTERPOLATED) interpolated += 1;
      else invalidSource += 1;

      const color = bilinearSample(source, mapped.x, mapped.y);
      const di = pixelIndex * 4;
      data[di] = color[0];
      data[di + 1] = color[1];
      data[di + 2] = color[2];
      data[di + 3] = level === MASK_INVALID ? 0 : 255;
    }
  }

  const total = width * height;
  return {
    image,
    mask,
    width,
    height,
    cropRect: crop,
    stats: {
      total,
      trusted,
      interpolated,
      invalid: total - trusted - interpolated,
      invalidSource,
      invalidFold,
      trustedRatio: trusted / total,
      interpolatedRatio: interpolated / total,
      invalidRatio: (total - trusted - interpolated) / total,
    },
  };
}

/** 把三级掩膜转成可导出/叠加的 RGBA 可视化图。 */
export function maskToImage(mask, width, height) {
  const image = createImage(width, height, [0, 0, 0, 255]);
  const data = image.data;
  for (let i = 0; i < mask.length; i += 1) {
    const di = i * 4;
    if (mask[i] === MASK_TRUSTED) {
      data[di] = 255; data[di + 1] = 255; data[di + 2] = 255; data[di + 3] = 255;
    } else if (mask[i] === MASK_INTERPOLATED) {
      data[di] = 255; data[di + 1] = 190; data[di + 2] = 60; data[di + 3] = 255;
    } else {
      data[di] = 24; data[di + 1] = 28; data[di + 2] = 38; data[di + 3] = 255;
    }
  }
  return image;
}

/**
 * 在二值矩阵中找最大的全 1 轴对齐矩形（单调栈）。
 * predicate(maskValue) 决定哪些掩膜级算“可用”。
 * 返回 { x, y, w, h }（输出像素坐标），无可用像素时返回 null。
 */
export function largestUsableRect(mask, width, height, predicate = (level) => level > 0) {
  const heights = new Int32Array(width);
  let best = null;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      heights[x] = predicate(mask[y * width + x]) ? heights[x] + 1 : 0;
    }
    const stack = [];
    for (let x = 0; x <= width; x += 1) {
      const currentHeight = x === width ? 0 : heights[x];
      while (stack.length > 0 && heights[stack[stack.length - 1]] > currentHeight) {
        const h = heights[stack.pop()];
        const left = stack.length > 0 ? stack[stack.length - 1] + 1 : 0;
        const rect = { x: left, y: y - h + 1, w: x - left, h };
        if (!best || rect.w * rect.h > best.w * best.h) best = rect;
      }
      if (x < width) stack.push(x);
    }
  }
  if (!best || best.w < 2 || best.h < 2) return null;
  return best;
}

/** 把规范裁切矩形映射回源图像的四角（用于在标注预览上画裁切框）。 */
export function cropFrameInSource(mesh, cropRect) {
  if (!cropRect) return null;
  const corners = [
    { u: cropRect.u0, v: cropRect.v0 },
    { u: cropRect.u1, v: cropRect.v0 },
    { u: cropRect.u1, v: cropRect.v1 },
    { u: cropRect.u0, v: cropRect.v1 },
  ];
  return corners.map((c) => {
    const p = sampleMesh(mesh, c.u, c.v);
    return { x: p.x, y: p.y };
  });
}

export { clamp };
