// 零依赖 RGBA 光栅工具：缓冲创建、像素读写、基础图元。
// 浏览器（ImageData）与 Node（png-codec 解码出的缓冲）都用同一套表示：
// { width, height, data: Uint8ClampedArray|Uint8Array, channels: 4 }

export function createRgba(width, height, fill = [0, 0, 0, 0]) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error(`RGBA 尺寸非法：${width}×${height}`);
  }
  const data = new Uint8ClampedArray(width * height * 4);
  if (fill) {
    const [r, g, b, a = 255] = fill;
    for (let i = 0; i < width * height; i += 1) {
      const o = i * 4;
      data[o] = r; data[o + 1] = g; data[o + 2] = b; data[o + 3] = a;
    }
  }
  return { width, height, data };
}

export function cloneRgba(buffer) {
  return { width: buffer.width, height: buffer.height, data: new Uint8ClampedArray(buffer.data) };
}

export function setPixel(buffer, x, y, [r, g, b, a = 255]) {
  const { width, height, data } = buffer;
  if (x < 0 || y < 0 || x >= width || y >= height) return;
  const o = (y * width + x) * 4;
  if (a >= 255) {
    data[o] = r; data[o + 1] = g; data[o + 2] = b; data[o + 3] = 255;
  } else if (a > 0) {
    // source-over 到已有像素
    const ia = a / 255;
    const da = data[o + 3] / 255;
    const outA = ia + da * (1 - ia);
    if (outA <= 0) return;
    data[o] = Math.round((r * ia + data[o] * da * (1 - ia)) / outA);
    data[o + 1] = Math.round((g * ia + data[o + 1] * da * (1 - ia)) / outA);
    data[o + 2] = Math.round((b * ia + data[o + 2] * da * (1 - ia)) / outA);
    data[o + 3] = Math.round(outA * 255);
  }
}

export function getPixel(buffer, x, y) {
  const { width, height, data } = buffer;
  if (x < 0 || y < 0 || x >= width || y >= height) return null;
  const o = (y * width + x) * 4;
  return [data[o], data[o + 1], data[o + 2], data[o + 3]];
}

// 纯色矩形（含半透明）。坐标取整；越界裁剪。
export function fillRect(buffer, x, y, width, height, color) {
  const x0 = Math.max(0, Math.round(x));
  const y0 = Math.max(0, Math.round(y));
  const x1 = Math.min(buffer.width, Math.round(x + width));
  const y1 = Math.min(buffer.height, Math.round(y + height));
  for (let py = y0; py < y1; py += 1) {
    for (let px = x0; px < x1; px += 1) setPixel(buffer, px, py, color);
  }
}

// 1px 描边矩形（诊断图用；坐标按像素格）。
export function strokeRect(buffer, x, y, width, height, color) {
  fillRect(buffer, x, y, width, 1, color);
  fillRect(buffer, x, y + height - 1, width, 1, color);
  fillRect(buffer, x, y, 1, height, color);
  fillRect(buffer, x + width - 1, y, 1, height, color);
}

// 直线（Bresenham，含端点）。
export function drawLine(buffer, x0, y0, x1, y1, color) {
  let x = Math.round(x0);
  let y = Math.round(y0);
  const xe = Math.round(x1);
  const ye = Math.round(y1);
  const dx = Math.abs(xe - x);
  const dy = -Math.abs(ye - y);
  const sx = x < xe ? 1 : -1;
  const sy = y < ye ? 1 : -1;
  let err = dx + dy;
  for (;;) {
    setPixel(buffer, x, y, color);
    if (x === xe && y === ye) break;
    const e2 = 2 * err;
    if (e2 >= dy) { err += dy; x += sx; }
    if (e2 <= dx) { err += dx; y += sy; }
  }
}

// 实心圆（中点圆 + 内部填充）。
export function fillCircle(buffer, cx, cy, radius, color) {
  const r2 = radius * radius;
  const x0 = Math.max(0, Math.floor(cx - radius));
  const x1 = Math.min(buffer.width - 1, Math.ceil(cx + radius));
  const y0 = Math.max(0, Math.floor(cy - radius));
  const y1 = Math.min(buffer.height - 1, Math.ceil(cy + radius));
  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) {
      const ddx = x + 0.5 - cx;
      const ddy = y + 0.5 - cy;
      if (ddx * ddx + ddy * ddy <= r2) setPixel(buffer, x, y, color);
    }
  }
}

// 实心多边形（扫描线填充，顶点整数或浮点均可）。
export function fillPolygon(buffer, points, color) {
  if (!Array.isArray(points) || points.length < 3) return;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const [, y] of points) {
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
  }
  const yStart = Math.max(0, Math.floor(minY));
  const yEnd = Math.min(buffer.height - 1, Math.ceil(maxY));
  for (let y = yStart; y <= yEnd; y += 1) {
    const scanY = y + 0.5;
    const crossings = [];
    for (let i = 0; i < points.length; i += 1) {
      const [ax, ay] = points[i];
      const [bx, by] = points[(i + 1) % points.length];
      if ((ay <= scanY && by > scanY) || (by <= scanY && ay > scanY)) {
        const t = (scanY - ay) / (by - ay);
        crossings.push(ax + t * (bx - ax));
      }
    }
    crossings.sort((a, b) => a - b);
    for (let i = 0; i + 1 < crossings.length; i += 2) {
      const xa = Math.max(0, Math.ceil(crossings[i] - 0.5));
      const xb = Math.min(buffer.width - 1, Math.floor(crossings[i + 1] - 0.5));
      for (let x = xa; x <= xb; x += 1) setPixel(buffer, x, y, color);
    }
  }
}

// 竖直线性渐变（顶色 -> 底色，均为 [r,g,b] 不透明）。
export function fillVerticalGradient(buffer, top, bottom) {
  const { width, height, data } = buffer;
  for (let y = 0; y < height; y += 1) {
    const t = height === 1 ? 0 : y / (height - 1);
    const r = Math.round(top[0] + (bottom[0] - top[0]) * t);
    const g = Math.round(top[1] + (bottom[1] - top[1]) * t);
    const b = Math.round(top[2] + (bottom[2] - top[2]) * t);
    for (let x = 0; x < width; x += 1) {
      const o = (y * width + x) * 4;
      data[o] = r; data[o + 1] = g; data[o + 2] = b; data[o + 3] = 255;
    }
  }
}

// 确定性伪随机（样片美术用，保证每次生成的 PNG 一致）。
export function seededRandom(seed) {
  let s = seed >>> 0;
  return function next() {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}
