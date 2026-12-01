// 原图坐标下的几何形状、掩码光栅化、羽化与连通域。
// 所有坐标都是输入 PNG 的原始像素坐标，与输出图像素一一对应。

import { blurGray } from './filter.js';

export function shapeBounds(shape) {
  if (shape.shape === 'rect') {
    return { x0: shape.x, y0: shape.y, x1: shape.x + shape.width, y1: shape.y + shape.height };
  }
  if (shape.shape === 'ellipse') {
    return { x0: shape.cx - shape.rx, y0: shape.cy - shape.ry, x1: shape.cx + shape.rx, y1: shape.cy + shape.ry };
  }
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const [x, y] of shape.points) {
    if (x < x0) x0 = x;
    if (y < y0) y0 = y;
    if (x > x1) x1 = x;
    if (y > y1) y1 = y;
  }
  return { x0, y0, x1, y1 };
}

export function shapeArea(shape) {
  if (shape.shape === 'rect') return shape.width * shape.height;
  if (shape.shape === 'ellipse') return Math.PI * shape.rx * shape.ry;
  let twice = 0;
  const pts = shape.points;
  for (let i = 0; i < pts.length; i += 1) {
    const [x1, y1] = pts[i];
    const [x2, y2] = pts[(i + 1) % pts.length];
    twice += x1 * y2 - x2 * y1;
  }
  return Math.abs(twice) / 2;
}

export function pointInShape(shape, x, y) {
  if (shape.shape === 'rect') {
    return x >= shape.x && x <= shape.x + shape.width && y >= shape.y && y <= shape.y + shape.height;
  }
  if (shape.shape === 'ellipse') {
    const dx = (x - shape.cx) / shape.rx;
    const dy = (y - shape.cy) / shape.ry;
    return dx * dx + dy * dy <= 1;
  }
  let inside = false;
  const pts = shape.points;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i];
    const [xj, yj] = pts[j];
    const intersect = yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi || 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/**
 * 把形状光栅化为二值覆盖掩码（像素中心采样）。
 * 返回 Float32Array(W*H)，内部为 1，外部为 0。
 */
export function rasterizeShape(shape, width, height) {
  const mask = new Float32Array(width * height);
  if (shape.shape === 'rect') {
    const x0 = Math.max(0, Math.floor(shape.x));
    const y0 = Math.max(0, Math.floor(shape.y));
    const x1 = Math.min(width, Math.ceil(shape.x + shape.width));
    const y1 = Math.min(height, Math.ceil(shape.y + shape.height));
    for (let y = y0; y < y1; y += 1) {
      const py = y + 0.5;
      for (let x = x0; x < x1; x += 1) {
        if (pointInShape(shape, x + 0.5, py)) mask[y * width + x] = 1;
      }
    }
    return mask;
  }
  if (shape.shape === 'ellipse') {
    const b = shapeBounds(shape);
    const x0 = Math.max(0, Math.floor(b.x0));
    const y0 = Math.max(0, Math.floor(b.y0));
    const x1 = Math.min(width, Math.ceil(b.x1));
    const y1 = Math.min(height, Math.ceil(b.y1));
    for (let y = y0; y < y1; y += 1) {
      for (let x = x0; x < x1; x += 1) {
        if (pointInShape(shape, x + 0.5, y + 0.5)) mask[y * width + x] = 1;
      }
    }
    return mask;
  }
  // polygon：扫描线填充
  const pts = shape.points;
  const b = shapeBounds(shape);
  const yStart = Math.max(0, Math.floor(b.y0));
  const yEnd = Math.min(height - 1, Math.ceil(b.y1));
  for (let y = yStart; y <= yEnd; y += 1) {
    const sy = y + 0.5;
    const crossings = [];
    for (let i = 0; i < pts.length; i += 1) {
      const [x1, y1] = pts[i];
      const [x2, y2] = pts[(i + 1) % pts.length];
      if ((y1 <= sy && y2 > sy) || (y2 <= sy && y1 > sy)) {
        const t = (sy - y1) / (y2 - y1);
        crossings.push(x1 + t * (x2 - x1));
      }
    }
    crossings.sort((a, b2) => a - b2);
    for (let i = 0; i + 1 < crossings.length; i += 2) {
      const xa = Math.max(0, Math.ceil(crossings[i] - 0.5));
      const xb = Math.min(width - 1, Math.floor(crossings[i + 1] - 0.5));
      for (let x = xa; x <= xb; x += 1) mask[y * width + x] = 1;
    }
  }
  return mask;
}

/** 二值掩码 → 羽化软掩码（高斯）。featherPx 为过渡带近似宽度。 */
export function featherMask(binary, width, height, featherPx) {
  if (!featherPx || featherPx <= 0) return new Float32Array(binary);
  const sigma = Math.max(0.6, featherPx / 2);
  return blurGray(binary, width, height, sigma);
}

/**
 * 连通域标记（4 邻接），用于把“暗且无空白依据”的像素聚成提示框。
 * input 为 Uint8Array/Uint8ClampedArray 的 0/1 掩码。
 */
export function labelComponents(binary, width, height, { minArea = 1 } = {}) {
  const labels = new Int32Array(width * height);
  const components = [];
  const stack = [];
  let nextLabel = 0;
  for (let start = 0; start < width * height; start += 1) {
    if (!binary[start] || labels[start]) continue;
    nextLabel += 1;
    const label = nextLabel;
    let area = 0;
    let x0 = width;
    let y0 = height;
    let x1 = -1;
    let y1 = -1;
    labels[start] = label;
    stack.length = 0;
    stack.push(start);
    while (stack.length) {
      const p = stack.pop();
      area += 1;
      const x = p % width;
      const y = (p / width) | 0;
      if (x < x0) x0 = x;
      if (y < y0) y0 = y;
      if (x > x1) x1 = x;
      if (y > y1) y1 = y;
      if (x > 0) {
        const q = p - 1;
        if (binary[q] && !labels[q]) { labels[q] = label; stack.push(q); }
      }
      if (x + 1 < width) {
        const q = p + 1;
        if (binary[q] && !labels[q]) { labels[q] = label; stack.push(q); }
      }
      if (y > 0) {
        const q = p - width;
        if (binary[q] && !labels[q]) { labels[q] = label; stack.push(q); }
      }
      if (y + 1 < height) {
        const q = p + width;
        if (binary[q] && !labels[q]) { labels[q] = label; stack.push(q); }
      }
    }
    if (area >= minArea) {
      components.push({ id: components.length + 1, label, area, bbox: { x0, y0, x1: x1 + 1, y1: y1 + 1 } });
    }
  }
  return components;
}

/** 计算两个形状掩码的交集面积（像素数，基于二值掩码）。 */
export function maskIntersectionArea(a, b) {
  let count = 0;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] > 0.5 && b[i] > 0.5) count += 1;
  }
  return count;
}
