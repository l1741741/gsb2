// 四图并排定位页：原图 / 亮度修正图 / 排版清稿 / 未确信区域图。
// 四个面板等比例、同坐标网格、同套区域编号与框色，保证同一区域可横向对照。
// 该页是「定位工件」，不修改三张正式输出本身。

import { createRaster8 } from './raster.js';
import { resizeRaster8, blitRaster8, fillRect, drawText, textWidth, drawLine, drawShapeOutline, drawTag } from './draw.js';
import { KIND_COLORS } from './uncertainty.js';

const PANEL_TITLES = [
  '1 ORIGINAL SCAN',
  '2 ILLUMINATION CORRECTED',
  '3 CLEAN MASTER FOR LAYOUT',
  '4 UNCERTAINTY MAP',
];

export function renderCompare({ images, maskSet, warnings, maxPanelWidth = 1500 }) {
  const { original, corrected, clean, uncertainty } = images;
  const W = original.width;
  const H = original.height;
  const scale = Math.min(1, maxPanelWidth / W);
  const pw = Math.max(1, Math.round(W * scale));
  const ph = Math.max(1, Math.round(H * scale));
  const margin = 28;
  const titleH = 30;
  const panelCellH = titleH + ph;
  const sheetW = margin * 3 + pw * 2;
  const sheetH = margin * 3 + panelCellH * 2;
  const sheet = createRaster8(sheetW, sheetH, 3, 255);

  const panels = [original, corrected, clean, uncertainty].map((raster) =>
    scale === 1 ? raster : resizeRaster8(raster, pw, ph));

  const positions = [
    { x: margin, y: margin },
    { x: margin * 2 + pw, y: margin },
    { x: margin, y: margin * 2 + panelCellH },
    { x: margin * 2 + pw, y: margin * 2 + panelCellH },
  ];

  panels.forEach((panel, idx) => {
    const pos = positions[idx];
    // 标题条
    fillRect(sheet, pos.x, pos.y, pw, titleH - 6, [245, 246, 248], 1);
    drawText(sheet, PANEL_TITLES[idx], pos.x + 8, pos.y + 8, [30, 34, 44], { scale: 2 });
    // 面板边框
    fillRect(sheet, pos.x - 1, pos.y + titleH - 7, pw + 2, ph + 2, [180, 184, 192], 1);
    blitRaster8(sheet, panel, pos.x, pos.y + titleH - 6);

    const panelOriginY = pos.y + titleH - 6;
    // 坐标网格（原图像素每 100 一条细线，每 500 标注坐标）。
    const gridStep = 100;
    for (let gx = 0; gx <= W; gx += gridStep) {
      const px = pos.x + Math.round(gx * scale);
      drawLine(sheet, px, panelOriginY, px, panelOriginY + ph, [120, 130, 150], { width: 1, alpha: gx % 500 === 0 ? 0.5 : 0.22 });
      if (gx % 500 === 0 && gx > 0) {
        drawTag(sheet, String(gx), px - 12, panelOriginY + 2, { bg: [255, 255, 255], fg: [70, 80, 100], scale: 1, pad: 1, alpha: 0.85 });
      }
    }
    for (let gy = 0; gy <= H; gy += gridStep) {
      const py = panelOriginY + Math.round(gy * scale);
      drawLine(sheet, pos.x, py, pos.x + pw, py, [120, 130, 150], { width: 1, alpha: gy % 500 === 0 ? 0.5 : 0.22 });
      if (gy % 500 === 0 && gy > 0) {
        drawTag(sheet, String(gy), pos.x + 2, py - 7, { bg: [255, 255, 255], fg: [70, 80, 100], scale: 1, pad: 1, alpha: 0.85 });
      }
    }

    // 同一套区域/采样框叠加到每个面板（仅对比页）。
    drawOverlaysOnPanel(sheet, maskSet, pos.x, panelOriginY, scale);

    // 面板序号角标
    drawTag(sheet, `P${idx + 1}`, pos.x + pw - 34, panelOriginY + 6, {
      bg: [30, 34, 44], fg: [255, 255, 255], scale: 2, pad: 3,
    });
  });

  // 底部图例说明条
  const legendY = sheetH - margin + 6;
  let lx = margin;
  const legendItems = [
    { color: KIND_COLORS.stamp, text: 'S STAMP' },
    { color: KIND_COLORS.photo, text: 'P PHOTO' },
    { color: KIND_COLORS.pencil, text: 'L PENCIL' },
    { color: KIND_COLORS.region, text: 'R REGION' },
    { color: [10, 140, 76], text: 'B BLANK SAMPLE (DASHED)' },
    { color: [196, 24, 32], text: 'W UNCERTAIN / WARNING' },
  ];
  for (const item of legendItems) {
    fillRect(sheet, lx, legendY + 2, 14, 10, item.color, 1);
    drawText(sheet, item.text, lx + 20, legendY + 4, [60, 64, 72], { scale: 1 });
    lx += 20 + textWidth(item.text, 1) + 26;
  }
  return sheet;
}

function drawOverlaysOnPanel(sheet, maskSet, ox, oy, scale) {
  // 缩放后的形状轮廓：把原坐标形状变换到面板坐标后绘制。
  const mapShape = (shape) => {
    if (shape.shape === 'rect') {
      return { shape: 'rect', x: ox + shape.x * scale, y: oy + shape.y * scale, width: shape.width * scale, height: shape.height * scale };
    }
    if (shape.shape === 'ellipse') {
      return { shape: 'ellipse', cx: ox + shape.cx * scale, cy: oy + shape.cy * scale, rx: shape.rx * scale, ry: shape.ry * scale };
    }
    return { shape: 'polygon', points: shape.points.map(([x, y]) => [ox + x * scale, oy + y * scale]) };
  };
  for (const rt of maskSet.samples) {
    drawShapeOutline(sheet, mapShape(rt.entry.shape), [10, 140, 76], { width: 2, alpha: 0.9, dash: 6 });
    const p = topLeft(rt.entry.shape);
    drawTag(sheet, rt.code, ox + p.x * scale + 2, oy + p.y * scale + 2, { bg: [10, 140, 76], scale: 1, pad: 1 });
  }
  for (const rt of maskSet.regions) {
    const color = KIND_COLORS[rt.entry.kind] ?? [120, 120, 120];
    drawShapeOutline(sheet, mapShape(rt.entry.shape), color, { width: 2, alpha: 0.95 });
    const p = topLeft(rt.entry.shape);
    drawTag(sheet, rt.code, ox + p.x * scale + 2, oy + p.y * scale + 2, { bg: color, scale: 1, pad: 1 });
  }
}

function topLeft(shape) {
  if (shape.shape === 'rect') return { x: shape.x, y: shape.y };
  if (shape.shape === 'ellipse') return { x: shape.cx - shape.rx, y: shape.cy - shape.ry };
  let x0 = Infinity;
  let y0 = Infinity;
  for (const [x, y] of shape.points) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); }
  return { x: x0, y: y0 };
}
