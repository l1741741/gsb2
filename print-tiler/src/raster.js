/**
 * 零依赖 RGBA 栅格：分幅页面的绘制全部在这个缓冲上完成，
 * Node（PNG 编码输出）与浏览器（转 ImageData 预览/打印）共用同一份像素。
 */
import { drawGlyphs, measureText } from './font.js';

export function parseColor(value) {
  if (Array.isArray(value)) return [value[0], value[1], value[2]];
  const hex = value.replace('#', '');
  if (!/^[0-9a-fA-F]{6}$/.test(hex)) {
    throw new TypeError(`颜色必须是 #RRGGBB，收到 ${value}`);
  }
  return [
    parseInt(hex.slice(0, 2), 16),
    parseInt(hex.slice(2, 4), 16),
    parseInt(hex.slice(4, 6), 16),
  ];
}

export class Raster {
  constructor(width, height, fill = '#ffffff') {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
      throw new RangeError(`栅格尺寸必须是正整数，收到 ${width}×${height}`);
    }
    this.width = width;
    this.height = height;
    this.data = new Uint8ClampedArray(width * height * 4);
    this.fillRect(0, 0, width, height, fill);
  }

  #setPixel(x, y, rgb, alpha = 255) {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height) return;
    const i = (y * this.width + x) * 4;
    if (alpha >= 255) {
      this.data[i] = rgb[0];
      this.data[i + 1] = rgb[1];
      this.data[i + 2] = rgb[2];
      this.data[i + 3] = 255;
    } else {
      // 简单 source-over，标记不需要抗锯齿，几乎用不到。
      const a = alpha / 255;
      this.data[i] = rgb[0] * a + this.data[i] * (1 - a);
      this.data[i + 1] = rgb[1] * a + this.data[i + 1] * (1 - a);
      this.data[i + 2] = rgb[2] * a + this.data[i + 2] * (1 - a);
      this.data[i + 3] = Math.max(this.data[i + 3], alpha);
    }
  }

  fillRect(x, y, w, h, color) {
    const rgb = parseColor(color);
    const x0 = Math.max(0, Math.floor(x));
    const y0 = Math.max(0, Math.floor(y));
    const x1 = Math.min(this.width, Math.ceil(x + w));
    const y1 = Math.min(this.height, Math.ceil(y + h));
    for (let py = y0; py < y1; py += 1) {
      for (let px = x0; px < x1; px += 1) this.#setPixel(px, py, rgb);
    }
  }

  /** Bresenham 直线（含端点，裁剪到画布内）。 */
  line(x0, y0, x1, y1, color, thickness = 1) {
    const rgb = parseColor(color);
    const half = Math.floor(thickness / 2);
    x0 = Math.round(x0); y0 = Math.round(y0); x1 = Math.round(x1); y1 = Math.round(y1);
    const dx = Math.abs(x1 - x0);
    const dy = -Math.abs(y1 - y0);
    const sx = x0 < x1 ? 1 : -1;
    const sy = y0 < y1 ? 1 : -1;
    let err = dx + dy;
    for (;;) {
      for (let ox = -half; ox <= half; ox += 1) {
        for (let oy = -half; oy <= half; oy += 1) this.#setPixel(x0 + ox, y0 + oy, rgb);
      }
      if (x0 === x1 && y0 === y1) break;
      const e2 = 2 * err;
      if (e2 >= dy) { err += dy; x0 += sx; }
      if (e2 <= dx) { err += dx; y0 += sy; }
    }
  }

  /** 空心矩形。 */
  strokeRect(x, y, w, h, color, thickness = 1) {
    this.line(x, y, x + w - 1, y, color, thickness);
    this.line(x, y + h - 1, x + w - 1, y + h - 1, color, thickness);
    this.line(x, y, x, y + h - 1, color, thickness);
    this.line(x + w - 1, y, x + w - 1, y + h - 1, color, thickness);
  }

  /** 十字对位标记：以 (cx,cy) 为中心，臂长 arm、留空 gap，外圈可选圆环近似。 */
  registrationMark(cx, cy, arm = 14, gap = 4, color = '#d40000') {
    const rgb = parseColor(color);
    this.line(cx - arm, cy, cx - gap, cy, color, 2);
    this.line(cx + gap, cy, cx + arm, cy, color, 2);
    this.line(cx, cy - arm, cx, cy - gap, color, 2);
    this.line(cx, cy + gap, cx, cy + arm, color, 2);
    // 中心一个实心点，圆环用 3×3 点代替，避免引入圆光栅化。
    this.#setPixel(cx, cy, rgb);
  }

  text(text, x, y, color, scale = 2) {
    drawGlyphs(this.data, this.width, text, Math.round(x), Math.round(y), parseColor(color), scale);
  }

  textWidth(text, scale = 2) {
    return measureText(text, scale);
  }

  /**
   * 从源 RGBA 缓冲复制一块（最近邻），用于把图像内容贴进页面内容框。
   * @param {Uint8ClampedArray} src 源缓冲
   * @param {number} srcWidth 源行宽
   * @param {object} srcRect {x,y,w,h} 源像素矩形
   * @param {object} dstRect {x,y,w,h} 目标矩形；逐输出像素反查源像素
   */
  copyFrom(src, srcWidth, srcHeight, srcRect, dstRect) {
    for (let py = 0; py < dstRect.h; py += 1) {
      const sy = srcRect.y + Math.min(srcRect.h - 1, Math.floor((py + 0.5) * srcRect.h / dstRect.h));
      for (let px = 0; px < dstRect.w; px += 1) {
        const sx = srcRect.x + Math.min(srcRect.w - 1, Math.floor((px + 0.5) * srcRect.w / dstRect.w));
        const si = (sy * srcWidth + sx) * 4;
        const di = ((dstRect.y + py) * this.width + dstRect.x + px) * 4;
        this.data[di] = src[si];
        this.data[di + 1] = src[si + 1];
        this.data[di + 2] = src[si + 2];
        this.data[di + 3] = src[si + 3];
      }
    }
  }

  /** 统计非白（非 #ffffff）像素数，校核标记是否越界进内容框。 */
  countNonWhite(x, y, w, h) {
    const x0 = Math.max(0, x);
    const y0 = Math.max(0, y);
    const x1 = Math.min(this.width, x + w);
    const y1 = Math.min(this.height, y + h);
    let count = 0;
    for (let py = y0; py < y1; py += 1) {
      for (let px = x0; px < x1; px += 1) {
        const i = (py * this.width + px) * 4;
        if (this.data[i] !== 255 || this.data[i + 1] !== 255 || this.data[i + 2] !== 255) count += 1;
      }
    }
    return count;
  }

  toImageData() {
    return new ImageData(new Uint8ClampedArray(this.data), this.width, this.height);
  }
}
