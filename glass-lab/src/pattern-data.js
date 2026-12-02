// 纯函数测试图案生成器：不依赖 DOM / Canvas，返回 RGBA 字节数组。
// 浏览器端把它放进 ImageData → 2D canvas → WebGL 纹理；
// Node 工具用它编码 assets/*.png 与对比度参考模型。
// 坐标约定：与 ImageData 一致，第 0 行是图案顶部。

import { PATTERN, OCCLUSION_CARD } from './spec.js';

function hslToRgb(h, s, l) {
  h = ((h % 360) + 360) % 360 / 360;
  if (s === 0) {
    const v = Math.round(l * 255);
    return [v, v, v];
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const hue2rgb = (t) => {
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  return [
    Math.round(hue2rgb(h + 1 / 3) * 255),
    Math.round(hue2rgb(h) * 255),
    Math.round(hue2rgb(h - 1 / 3) * 255),
  ];
}

function fillRect(data, w, x0, y0, rw, rh, color) {
  const [r, g, b, a = 255] = color;
  const x1 = Math.min(w, x0 + rw);
  const y1 = Math.min(data.length / 4 / w, y0 + rh);
  for (let y = Math.max(0, y0); y < y1; y++) {
    let i = (y * w + Math.max(0, x0)) * 4;
    for (let x = Math.max(0, x0); x < x1; x++) {
      data[i] = r; data[i + 1] = g; data[i + 2] = b; data[i + 3] = a;
      i += 4;
    }
  }
}

// 标准彩色格 + 灰阶 + 黑白棋盘测试板（PATTERN 规格）
export function renderPatternPixels() {
  const { width: W, height: H } = PATTERN;
  const data = new Uint8Array(W * H * 4);
  fillRect(data, W, 0, 0, W, H, [...PATTERN.background, 255]);

  // 外框
  const b = PATTERN.border;
  fillRect(data, W, 0, 0, W, 6, b);
  fillRect(data, W, 0, H - 6, W, 6, b);
  fillRect(data, W, 0, 0, 6, H, b);
  fillRect(data, W, W - 6, 0, 6, H, b);

  const cg = PATTERN.colorGrid;
  for (let row = 0; row < cg.rows; row++) {
    const light = cg.lightStart + row * cg.lightStep;
    for (let col = 0; col < cg.cols; col++) {
      const rgb = hslToRgb(col * cg.hueStep, cg.sat, light);
      const x = Math.round(cg.x + col * cg.cellW + 3);
      const y = Math.round(cg.y + row * cg.cellH + 3);
      const cw = Math.round(cg.cellW) - 6;
      const ch = cg.cellH - 6;
      fillRect(data, W, x, y, cw, ch, [...rgb, 255]);
      // 每个色块左上角加一个深色小角标块，帮助目视定位（不进入中心取样区）
      fillRect(data, W, x + 6, y + 6, 10, 10, [10, 14, 22, 200]);
    }
  }

  const gr = PATTERN.grayRamp;
  for (let i = 0; i < gr.steps; i++) {
    const v = Math.round((i / (gr.steps - 1)) * 255);
    const x = Math.round(gr.x + (i * gr.w) / gr.steps);
    const w = Math.ceil(gr.w / gr.steps);
    fillRect(data, W, x, gr.y, w, gr.h, [v, v, v, 255]);
  }

  const ck = PATTERN.checker;
  for (let row = 0; row < ck.rows; row++) {
    for (let col = 0; col < ck.cols; col++) {
      const on = (col + row) % 2 === 0;
      const x = Math.round(ck.x + col * ck.cellW);
      const y = Math.round(ck.y + row * ck.cellH);
      const cw = Math.ceil(ck.cellW);
      fillRect(data, W, x, y, cw, ck.cellH, on ? [255, 255, 255, 255] : [0, 0, 0, 255]);
    }
  }

  return { width: W, height: H, data };
}

// 遮挡示例卡片：迷你黑白棋盘 + 彩色条
export function renderOcclusionCardPixels() {
  const { width: W, height: H } = OCCLUSION_CARD;
  const data = new Uint8Array(W * H * 4);
  fillRect(data, W, 0, 0, W, H, [240, 242, 248, 255]);
  const ck = OCCLUSION_CARD.checker;
  for (let row = 0; row < ck.rows; row++) {
    for (let col = 0; col < ck.cols; col++) {
      const on = (col + row) % 2 === 0;
      fillRect(
        data, W,
        ck.x + col * ck.cell, ck.y + row * ck.cell,
        ck.cell, ck.cell,
        on ? [255, 255, 255, 255] : [12, 16, 26, 255],
      );
    }
  }
  OCCLUSION_CARD.colorStrip.colors.forEach((c, i) => {
    fillRect(data, W, 24 + i * 92, OCCLUSION_CARD.colorStrip.y, 84, OCCLUSION_CARD.colorStrip.h, [...c, 255]);
  });
  return { width: W, height: H, data };
}
