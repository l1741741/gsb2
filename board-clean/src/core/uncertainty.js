// 未确信区域图：与输入同尺寸、同坐标，把置信度热力、暗区警告框、
// 全部保护区/采样区轮廓与编号画在一张图上，便于和另外两张输出逐区对照。

import { createRaster8, clamp01 } from './raster.js';
import { drawShapeOutline, drawTag, drawText, fillRect, drawLine } from './draw.js';

export const KIND_COLORS = Object.freeze({
  stamp: [224, 59, 59],
  photo: [47, 111, 237],
  pencil: [22, 158, 84],
  line: [22, 158, 84],
  region: [146, 84, 222],
});

function heatStyle(conf) {
  if (conf < 0.4) return { color: [214, 58, 48] };
  if (conf < 0.82) return { color: [238, 168, 38] };
  return null;
}

/**
 * @param {object} args
 * @param {Raster8} args.corrected8 亮度修正图（作淡底）
 * @param {Float32Array} args.confidence 每像素置信度 0..1
 * @param {Array} args.warnings analyzeIllumination 的 warnings
 * @param {Array} args.regionRuntimes buildMaskSet().regions（含 entry/code）
 * @param {Array} args.sampleRuntimes buildMaskSet().samples
 */
export function renderUncertainty({ corrected8, confidence, warnings, regionRuntimes, sampleRuntimes }) {
  const { width, height } = corrected8;
  const img = createRaster8(width, height, 3);
  const src = corrected8.data;
  const dst = img.data;

  // 淡色底：修正图向纸白混合，保证标注与热力都清晰。
  for (let p = 0; p < width * height; p += 1) {
    const i = p * 3;
    dst[i] = Math.round(src[i] * 0.72 + 250 * 0.28);
    dst[i + 1] = Math.round(src[i + 1] * 0.72 + 248 * 0.28);
    dst[i + 2] = Math.round(src[i + 2] * 0.72 + 240 * 0.28);
  }

  // 置信度热力叠加：只在 conf<0.82 的风险区着色，alpha 随风险增强，
  // 命中无依据暗区的低置信核心（≤0.22）呈明显红色。
  for (let p = 0; p < width * height; p += 1) {
    const conf = confidence[p];
    const heat = heatStyle(conf);
    if (!heat) continue;
    const risk = clamp01((0.82 - conf) / 0.82);
    const a = 0.1 + 0.5 * risk;
    const i = p * 3;
    const [r, g, b] = heat.color;
    dst[i] = Math.round(dst[i] * (1 - a) + r * a);
    dst[i + 1] = Math.round(dst[i + 1] * (1 - a) + g * a);
    dst[i + 2] = Math.round(dst[i + 2] * (1 - a) + b * a);
  }

  // 置信度图例（右上角小色带，仅画在本图内，不改变坐标尺寸）。
  const rampW = 132;
  const rampH = 10;
  const rx = width - rampW - 16;
  const ry = 14;
  fillRect(img, rx - 8, ry - 20, rampW + 16, rampH + 30, [255, 255, 255], 0.82);
  for (let i = 0; i < rampW; i += 1) {
    const t = i / (rampW - 1); // 0=低确信(红) → 1=高确信(绿)
    const c = t < 0.5
      ? [Math.round(214 + (238 - 214) * (t / 0.5)), Math.round(58 + (168 - 58) * (t / 0.5)), Math.round(48 + (38 - 48) * (t / 0.5))]
      : [Math.round(238 + (46 - 238) * ((t - 0.5) / 0.5)), Math.round(168 + (158 - 168) * ((t - 0.5) / 0.5)), Math.round(38 + (84 - 38) * ((t - 0.5) / 0.5))];
    fillRect(img, rx + i, ry, 1, rampH, c, 1);
  }
  drawText(img, 'LOW', rx, ry + rampH + 4, [180, 40, 35], { scale: 1 });
  drawText(img, 'CONF', rx + rampW / 2 - 15, ry - 13, [60, 60, 60], { scale: 1 });
  drawText(img, 'HIGH', rx + rampW - 30, ry + rampH + 4, [20, 130, 70], { scale: 1 });

  // 空白采样区：绿色虚线框 + B 编号。
  for (const rt of sampleRuntimes) {
    drawShapeOutline(img, rt.entry.shape, [10, 140, 76], { width: 2, alpha: 0.95, dash: 8 });
    const b = shapeTopLeft(rt.entry.shape);
    drawTag(img, rt.code, b.x + 2, b.y + 2, { bg: [10, 140, 76], scale: 1 });
  }

  // 保护区：按类型配色实线框 + 编号。
  for (const rt of regionRuntimes) {
    const color = KIND_COLORS[rt.entry.kind] ?? [120, 120, 120];
    drawShapeOutline(img, rt.entry.shape, color, { width: 3, alpha: 0.95 });
    const b = shapeTopLeft(rt.entry.shape);
    drawTag(img, rt.code, b.x + 2, b.y + 2, { bg: color, scale: 1 });
  }

  // 未确信警告框：红色粗框 + W 编号（与 report.json 的 warnings[].id 对应）。
  for (const w of warnings) {
    if (!w.bbox || w.code === 'no-blank-samples' || w.id.startsWith('W-sample-')) continue;
    const { x0, y0, x1, y1 } = w.bbox;
    drawRectOutlineLocal(img, x0, y0, x1 - x0, y1 - y0, [196, 24, 32], 4);
    const tagY = y0 - 18 >= 0 ? y0 - 18 : y1 + 4;
    drawTag(img, w.id, x0 + 2, tagY, { bg: [196, 24, 32], scale: 2 });
  }

  return img;
}

function drawRectOutlineLocal(img, x, y, w, h, color, width) {
  // 比 drawRectOutline 更粗的警告框，避免被区域框盖住时看不清。
  for (let t = 0; t < width; t += 1) {
    drawLine(img, x - t, y - t, x + w + t, y - t, color, { width: 1, alpha: 0.9 });
    drawLine(img, x + w + t, y - t, x + w + t, y + h + t, color, { width: 1, alpha: 0.9 });
    drawLine(img, x + w + t, y + h + t, x - t, y + h + t, color, { width: 1, alpha: 0.9 });
    drawLine(img, x - t, y + h + t, x - t, y - t, color, { width: 1, alpha: 0.9 });
  }
}

function shapeTopLeft(shape) {
  if (shape.shape === 'rect') return { x: shape.x, y: shape.y };
  if (shape.shape === 'ellipse') return { x: shape.cx - shape.rx, y: shape.cy - shape.ry };
  let x0 = Infinity;
  let y0 = Infinity;
  for (const [x, y] of shape.points) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); }
  return { x: x0, y: y0 };
}
