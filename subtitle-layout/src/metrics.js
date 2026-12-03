// 字宽模型。
//
// 排版引擎只依赖一个 measure(ch) => 像素宽 的函数，因此同一份模型可以
// 在 Node（确定性 em 模型）和浏览器（Canvas measureText）之间替换。
// 位置单里记录生成时使用的 font，回读重画时用同一模型即可与预览一致。

import { isWide } from './text.js';

// 确定性模型：宽字符 1.0em，窄字符 0.55em，普通空格 0.28em。
// 与具体字体解耦，保证 Node 测试与位置单结果可复现。
export function createEmMeasurer(font) {
  if (!font || !Number.isFinite(font.fontPx) || font.fontPx <= 0) {
    throw new TypeError('font.fontPx 必须是正数');
  }
  const em = font.fontPx;
  return function measure(ch) {
    if (ch === ' ' || ch === ' ') return em * 0.28;
    return isWide(ch) ? em : em * 0.55;
  };
}

// 浏览器 Canvas 模型。要求调用方已经 ctx.setFont(...)。
export function createCanvasMeasurer(ctx) {
  if (!ctx || typeof ctx.measureText !== 'function') {
    throw new TypeError('需要 Canvas 2D context');
  }
  return function measure(ch) {
    return ctx.measureText(ch).width;
  };
}

export function canvasFont(font) {
  const family = font.family || 'sans-serif';
  const weight = font.weight || 400;
  return `${weight} ${font.fontPx}px ${family}`;
}
