// 纯图像缓冲与软件光栅工具（同构：Node CLI / 测试 / 浏览器均可引用）。
// ImageBuffer 约定：{ width, height, data: Uint8ClampedArray|Uint8Array }，RGBA 顺序。

export function createImage(width, height, fill = [0, 0, 0, 0]) {
  const data = new Uint8ClampedArray(width * height * 4);
  if (fill) {
    const [r, g, b, a = 255] = fill;
    for (let i = 0; i < width * height; i += 1) {
      data[i * 4] = r;
      data[i * 4 + 1] = g;
      data[i * 4 + 2] = b;
      data[i * 4 + 3] = a;
    }
  }
  return { width, height, data };
}

export function cloneImage(image) {
  return { width: image.width, height: image.height, data: new Uint8ClampedArray(image.data) };
}

/**
 * 双线性采样。坐标为像素中心约定之外的任意浮点像素坐标；
 * 调用方通常已做边界检查，这里仍做边缘 clamp 以防越界。
 * 返回 [r, g, b, a]。
 */
export function bilinearSample(image, x, y) {
  const { width, height, data } = image;
  const cx = Math.min(Math.max(x, 0), width - 1);
  const cy = Math.min(Math.max(y, 0), height - 1);
  const x0 = Math.floor(cx);
  const y0 = Math.floor(cy);
  const x1 = Math.min(x0 + 1, width - 1);
  const y1 = Math.min(y0 + 1, height - 1);
  const fx = cx - x0;
  const fy = cy - y0;
  const i00 = (y0 * width + x0) * 4;
  const i10 = (y0 * width + x1) * 4;
  const i01 = (y1 * width + x0) * 4;
  const i11 = (y1 * width + x1) * 4;
  const w00 = (1 - fx) * (1 - fy);
  const w10 = fx * (1 - fy);
  const w01 = (1 - fx) * fy;
  const w11 = fx * fy;
  const out = [0, 0, 0, 255];
  for (let c = 0; c < 4; c += 1) {
    out[c] = data[i00 + c] * w00 + data[i10 + c] * w10
      + data[i01 + c] * w01 + data[i11 + c] * w11;
  }
  return out;
}

function blendOpaque(data, index, color, alpha = 255) {
  const [r, g, b] = color;
  if (alpha >= 255) {
    data[index] = r;
    data[index + 1] = g;
    data[index + 2] = b;
    data[index + 3] = 255;
  } else {
    const a = alpha / 255;
    const ia = 1 - a;
    data[index] = data[index] * ia + r * a;
    data[index + 1] = data[index + 1] * ia + g * a;
    data[index + 2] = data[index + 2] * ia + b * a;
    data[index + 3] = Math.max(data[index + 3], alpha);
  }
}

export function fillRect(image, x, y, w, h, color) {
  const x0 = Math.max(0, Math.round(x));
  const y0 = Math.max(0, Math.round(y));
  const x1 = Math.min(image.width, Math.round(x + w));
  const y1 = Math.min(image.height, Math.round(y + h));
  for (let yy = y0; yy < y1; yy += 1) {
    for (let xx = x0; xx < x1; xx += 1) {
      blendOpaque(image.data, (yy * image.width + xx) * 4, color);
    }
  }
}

export function fillCircle(image, cx, cy, radius, color) {
  const x0 = Math.max(0, Math.floor(cx - radius));
  const x1 = Math.min(image.width - 1, Math.ceil(cx + radius));
  const y0 = Math.max(0, Math.floor(cy - radius));
  const y1 = Math.min(image.height - 1, Math.ceil(cy + radius));
  const r2 = radius * radius;
  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) {
      const dx = x + 0.5 - cx;
      const dy = y + 0.5 - cy;
      if (dx * dx + dy * dy <= r2) {
        blendOpaque(image.data, (y * image.width + x) * 4, color);
      }
    }
  }
}

/**
 * 粗线：沿线段以步进绘制圆帽，等价于带圆头的粗实线（样例生成用）。
 */
export function strokeLine(image, x0, y0, x1, y1, color, width = 3) {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const length = Math.hypot(dx, dy);
  const radius = width / 2;
  const steps = Math.max(1, Math.ceil(length / Math.max(0.6, width * 0.25)));
  for (let s = 0; s <= steps; s += 1) {
    const t = s / steps;
    fillCircle(image, x0 + dx * t, y0 + dy * t, radius, color);
  }
}

/** 把 ImageBuffer 转成浏览器 ImageData（app.js 使用）。 */
export function toImageData(image) {
  return new ImageData(new Uint8ClampedArray(image.data), image.width, image.height);
}
