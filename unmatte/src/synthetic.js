// 自生成半透明素材与输入扰动，全部确定性可复现（种子 PRNG）。
import { srgbToLinear, linearToSrgb } from './color.js';
import { mulberry32, gaussian, clamp } from './mathutil.js';

/** 工作空间浮点 RGBA 画布（直色，alpha 线性） */
export class FCanvas {
  constructor(width, height, mode) {
    this.width = width;
    this.height = height;
    this.mode = mode; // 'srgb' | 'linear'
    this.n = width * height;
    this.rgb = new Float64Array(this.n * 3);
    this.alpha = new Float64Array(this.n);
  }

  idx(x, y) {
    return (y * this.width + x) * 4;
  }

  /** 在指定 coverage（α）区域上按 over 画一层工作空间颜色 */
  paint(covFn, colorRgb, layerAlpha = 1) {
    for (let y = 0; y < this.height; y++) {
      for (let x = 0; x < this.width; x++) {
        const cov = clamp(covFn(x + 0.5, y + 0.5) * layerAlpha, 0, 1);
        if (cov <= 0) continue;
        const i = y * this.width + x;
        const a0 = this.alpha[i];
        const aNew = cov + a0 * (1 - cov);
        if (aNew <= 0) continue;
        for (let c = 0; c < 3; c++) {
          const f0 = this.rgb[i * 3 + c];
          const over = cov * colorRgb[c] + (1 - cov) * (a0 * f0);
          this.rgb[i * 3 + c] = aNew > 0 ? over / aNew : 0;
        }
        this.alpha[i] = aNew;
      }
    }
  }

  /** 径向软圆：边缘 1.5px 线性过渡，天然产生半透明像素 */
  static softCircle(cx, cy, r) {
    return (x, y) => {
      const d = Math.hypot(x - cx, y - cy);
      return clamp((r + 0.75 - d) / 1.5, 0, 1);
    };
  }

  /** 旋转圆角矩形的软覆盖 */
  static softRotatedRect(cx, cy, w, h, angleDeg) {
    const ang = angleDeg * Math.PI / 180;
    const ca = Math.cos(ang), sa = Math.sin(ang);
    return (x, y) => {
      const dx = x - cx, dy = y - cy;
      const lx = dx * ca + dy * sa;
      const ly = -dx * sa + dy * ca;
      const qx = Math.abs(lx) - w / 2;
      const qy = Math.abs(ly) - h / 2;
      const outside = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0);
      return clamp(0.75 - outside, 0, 1);
    };
  }

  /** 线性渐变软带：α 与颜色都随位置变化，模拟刷出来的透明边 */
  static softGradientBand(x0, x1) {
    return (x, y) => clamp((x - x0) / (x1 - x0), 0, 1);
  }
}

/** 直色 RGBA 浮点画布 → 8-bit sRGB RGBA PNG 字节 */
export function quantizeRgba(canvas) {
  const out = new Uint8Array(canvas.n * 4);
  for (let i = 0; i < canvas.n; i++) {
    for (let c = 0; c < 3; c++) {
      const v = canvas.mode === 'linear' ? linearToSrgb(canvas.rgb[i * 3 + c]) : canvas.rgb[i * 3 + c];
      out[i * 4 + c] = Math.round(clamp(v, 0, 1) * 255);
    }
    out[i * 4 + 3] = Math.round(clamp(canvas.alpha[i], 0, 1) * 255);
  }
  return out;
}

/** 工作空间内 over 到不透明底色，输出 8-bit sRGB RGB 字节（PNG RGBA，α=255） */
export function compositeToBytes(canvas, bgRgb255) {
  const bg = bgRgb255.map((v) => {
    const e = v / 255;
    return canvas.mode === 'linear' ? srgbToLinear(e) : e;
  });
  const out = new Uint8Array(canvas.n * 4).fill(255);
  for (let i = 0; i < canvas.n; i++) {
    const a = canvas.alpha[i];
    for (let c = 0; c < 3; c++) {
      const v = a * canvas.rgb[i * 3 + c] + (1 - a) * bg[c];
      const enc = canvas.mode === 'linear' ? linearToSrgb(v) : v;
      out[i * 4 + c] = Math.round(clamp(enc, 0, 1) * 255);
    }
  }
  return out;
}

/**
 * 输入扰动：
 *  - gaussLsb：高斯测量噪声（标准差，LSB）
 *  - banding：压色/色阶量化步长（LSB，例如 4 表示压到每通道 64 级）
 *  - jpegSat：通道独立的轻微饱和度漂移（-1..1 的比例乘到 (v-128)）
 *  - patch：{x,y,w,h, shift:[dr,dg,db]} 只在图1注入矛盾块，模拟两份输入打架
 */
export function perturb(rgbaBytes, width, height, seed, opts = {}) {
  const { gaussLsb = 0, banding = 1, jpegSat = 0, patch = null } = opts;
  const rand = mulberry32(seed);
  const out = new Uint8Array(rgbaBytes);
  for (let i = 0; i < width * height; i++) {
    const inPatch = patch
      && i % width >= patch.x && i % width < patch.x + patch.w
      && ((i / width) | 0) >= patch.y && ((i / width) | 0) < patch.y + patch.h;
    for (let c = 0; c < 3; c++) {
      let v = out[i * 4 + c];
      if (jpegSat) v = 128 + (v - 128) * (1 + jpegSat * (rand() - 0.5) * 2);
      if (gaussLsb) v += gaussian(rand) * gaussLsb;
      if (inPatch) v += patch.shift[c];
      v = clamp(v, 0, 255);
      if (banding > 1) v = clamp(Math.round(v / banding) * banding, 0, 255);
      out[i * 4 + c] = Math.round(v);
    }
  }
  return out;
}

/**
 * 生成标准测试素材（确定性）：软圆 + 旋转矩形 + 渐变透明带，多层半透明叠加。
 * @returns {{canvas:FCanvas, truthRgba:Uint8Array, comp1:Uint8Array, comp2:Uint8Array,
 *            bg1:number[], bg2:number[], width:number, height:number}}
 */
export function makeDefaultAsset(mode = 'srgb', width = 96, height = 72) {
  const cv = new FCanvas(width, height, mode);
  const enc = (rgb) => rgb.map((v) => (mode === 'linear' ? srgbToLinear(v / 255) : v / 255));

  cv.paint(FCanvas.softCircle(30, 26, 16), enc([220, 70, 60]), 0.92);
  cv.paint(FCanvas.softRotatedRect(62, 44, 30, 22, 28), enc([60, 120, 220]), 0.75);
  cv.paint(FCanvas.softGradientBand(8, 46), enc([80, 200, 120]), 0.55);
  // 一层很淡的高光，专门制造低 α 边缘
  cv.paint(FCanvas.softCircle(36, 20, 10), enc([255, 245, 220]), 0.18);

  const bg1 = [245, 246, 248]; // 浅底
  const bg2 = [24, 26, 32];     // 深底
  return {
    canvas: cv,
    width, height,
    truthRgba: quantizeRgba(cv),
    comp1: compositeToBytes(cv, bg1),
    comp2: compositeToBytes(cv, bg2),
    bg1, bg2,
  };
}
