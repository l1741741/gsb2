// 清稿基调映射：把亮度修正后的图像转成「纸白 + 墨色 + 保留淡铅笔线」的灰层。
// 关键不是全局二值化，而是：
//  1) 高亮度纸区经软膝曲线清成纯白，压掉纸张噪点；
//  2) 淡铅笔线即使全局反差小，也通过局部背景差信号被保留为可见灰线；
//  3) 保护区内可使用更强的线增强参数（pencil 处理）。

import { clamp01, smoothstep } from './raster.js';
import { blurGray } from './filter.js';

/**
 * 渲染灰度清稿层（Float32 RGB，三通道同值）。
 * @param {Float32RGB} corrected 亮度修正后的 RGB
 * @param {object} lineParams processing.line
 */
export function renderGrayClean(corrected, lineParams) {
  const { width, height, data } = corrected;
  const y = new Float32Array(width * height);
  for (let p = 0; p < width * height; p += 1) {
    const i = p * 3;
    y[p] = 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
  }
  const bg = blurGray(y, width, height, lineParams.localSigma ?? 1.6);
  // 全局色调曲线使用轻度去噪亮度，避免纸张颗粒被曲线压成 speckle；
  // 细线信号仍用原始亮度与局部背景之差，保证 1px 铅笔线不被模糊掉。
  const yBase = blurGray(y, width, height, lineParams.denoiseSigma ?? 0.8);
  const out = { width, height, data: new Float32Array(width * height * 3) };
  const wp = lineParams.whitePoint;
  const bp = lineParams.blackPoint;
  const knee0 = lineParams.knee0 ?? 0.06;
  const knee1 = lineParams.knee1 ?? 0.55;
  const lineKnee0 = lineParams.lineKnee0 ?? 0.22;
  const lineKnee1 = lineParams.lineKnee1 ?? 0.88;
  const signalStrength = lineParams.signalStrength ?? 26;
  const inkFloor = lineParams.inkFloor ?? 20; // 最浓墨对应的灰值

  for (let p = 0; p < width * height; p += 1) {
    const yv = yBase[p];
    // 全局墨水比例：whitePoint 以上为 0（纸白），blackPoint 以下为 1（浓墨）。
    const t = clamp01((wp - yv) / (wp - bp));
    const kGlobal = smoothstep(knee0, knee1, t);

    // 局部细线信号：相对局部背景更暗的量。1px 铅笔线在 sigma≈1.8 的
    // 局部背景中仍有 15~30 的暗差，而纸张噪点通常 < 6；软膝保证噪点不被成线。
    const signal = Math.max(0, bg[p] - y[p]);
    const lineAmt = clamp01(signal / signalStrength);
    const kLine = smoothstep(lineKnee0, lineKnee1, lineAmt);

    const k = Math.max(kGlobal, kLine);
    const gray = 255 - (255 - inkFloor) * k;
    const i = p * 3;
    out.data[i] = gray;
    out.data[i + 1] = gray;
    out.data[i + 2] = gray;
  }
  return out;
}

/**
 * 图章彩色印泥显著性 alpha（0..1）。
 * 红色/蓝色等彩色印泥靠通道色度或红-绿蓝差检出；
 * 普通灰黑线条与白纸的色度接近 0，不会被当作图章保留。
 */
export function stampInkAlpha(corrected, stampParams) {
  const { width, height, data } = corrected;
  const alpha = new Float32Array(width * height);
  const lo = stampParams.chromaLow ?? 16;
  const hi = stampParams.chromaHigh ?? 64;
  for (let p = 0; p < width * height; p += 1) {
    const i = p * 3;
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    const mx = Math.max(r, g, b);
    const mn = Math.min(r, g, b);
    const chroma = mx - mn;
    const redness = r - Math.max(g, b);
    const score = Math.max(chroma, redness * 1.1);
    alpha[p] = smoothstep(lo, hi, score);
  }
  return alpha;
}
