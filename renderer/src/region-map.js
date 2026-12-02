// 处理区域图：把标注区域、优先级、交叉重叠与低对比提示画成一张与原图同坐标
// 体系的示意图。只依赖 Painter 接口（fillRect/strokeRect/line/text），
// 浏览器传 Canvas2D 适配器，Node/CLI 传 SoftwareCanvas。
import { REGION_TYPES } from './regions.js';
import { hexToRgb, rgbToCss } from './geometry.js';

export function hexWithAlpha(hex, alpha) {
  return rgbToCss(hexToRgb(hex), alpha);
}

/** 在矩形内画 45° 斜线阴影（用于重叠区），线段被严格裁剪在矩形内。 */
function hatchRect(p, rect, color, spacing, lineWidth) {
  const { x: rx, y: ry, width: rw, height: rh } = rect;
  for (let c = -rh; c <= rw; c += spacing) {
    // 直线 y = x + c 与矩形的交点
    const x0 = Math.max(rx, ry - c);
    const x1 = Math.min(rx + rw, ry + rh - c);
    if (x1 - x0 < 1) continue;
    p.line(x0, x0 + c, x1, x1 + c, color, lineWidth);
  }
}

function dashedRect(p, x, y, w, h, color, lineWidth, dash, gap) {
  const drawDashedH = (yy, x0, x1) => {
    for (let xx = x0; xx < x1; xx += dash + gap) {
      p.line(xx, yy, Math.min(xx + dash, x1), yy, color, lineWidth);
    }
  };
  const drawDashedV = (xx, y0, y1) => {
    for (let yy = y0; yy < y1; yy += dash + gap) {
      p.line(xx, yy, xx, Math.min(yy + dash, y1), color, lineWidth);
    }
  };
  drawDashedH(y, x, x + w);
  drawDashedH(y + h, x, x + w);
  drawDashedV(x, y, y + h);
  drawDashedV(x + w, y, y + h);
}

/**
 * @param {object} p Painter
 * @param {object} model
 *  width,height,regions,hints,overlaps,selectedId,focusHintId,showHints,legend,scale
 */
export function drawRegionMap(p, model) {
  const W = model.width;
  const H = model.height;
  const u = model.scale ?? 1;
  const regions = model.regions ?? [];
  const hints = model.hints ?? [];
  const overlaps = model.overlaps ?? [];
  const showHints = model.showHints !== false;
  const showLegend = model.legend !== false;

  // 绘制顺序与引擎合成一致：优先级升序，高优先级（交叉胜者）后画、压在上面
  const orderedRegions = regions
    .map((region, index) => ({ region, index }))
    .sort((a, b) => a.region.priority - b.region.priority || a.index - b.index)
    .map((entry) => entry.region);

  // 底图与坐标网格（每 100 原图像素一格，每 200 标注真实坐标；u 只影响线宽/字号）
  p.fillRect(0, 0, W, H, '#eef2f7');
  for (let x = 100; x < W; x += 100) {
    p.line(x, 0, x, H, '#d9e0ea', Math.max(1, u));
  }
  for (let y = 100; y < H; y += 100) {
    p.line(0, y, W, y, '#d9e0ea', Math.max(1, u));
  }
  const coordSize = Math.max(9, 11 * u);
  for (let x = 200; x < W; x += 200) {
    p.text(String(x), x + 3, 2, { size: coordSize, color: '#8a97a8' });
  }
  for (let y = 200; y < H; y += 200) {
    p.text(String(y), 3, y + 2, { size: coordSize, color: '#8a97a8' });
  }

  // 低对比提示瓦片
  if (showHints) {
    for (const hint of hints) {
      const focused = hint.id === model.focusHintId;
      p.fillRect(hint.x, hint.y, hint.width, hint.height, 'rgba(245,158,11,0.22)');
      dashedRect(
        p, hint.x, hint.y, hint.width, hint.height,
        focused ? '#b45309' : 'rgba(217,119,6,0.95)',
        Math.max(1.5, 2 * u), 8 * u, 5 * u,
      );
    }
  }

  // 区域半透明填充（按优先级顺序）
  for (const region of orderedRegions) {
    const meta = REGION_TYPES[region.type];
    p.fillRect(region.x, region.y, region.width, region.height, hexWithAlpha(meta.color, 0.2));
  }

  // 交叉重叠阴影
  for (const overlap of overlaps) {
    hatchRect(p, overlap.rect, 'rgba(23,32,48,0.30)', 12 * u, Math.max(1, 1.6 * u));
  }

  // 区域边框与编号徽标（高优先级后画，交叉处胜者可见）
  const badgeSize = Math.max(11, 13 * u);
  for (const region of orderedRegions) {
    const meta = REGION_TYPES[region.type];
    const selected = region.id === model.selectedId;
    p.strokeRect(
      region.x, region.y, region.width, region.height,
      selected ? '#ffffff' : meta.color,
      (selected ? 3.5 : 2.2) * u,
    );
    const badgeText = `${region.id} ${meta.short} P${region.priority}`;
    const textWidth = p.measureText ? p.measureText(badgeText, { size: badgeSize, weight: 'bold' }) : badgeText.length * 7 * u;
    const badgeH = badgeSize * 1.55;
    const bx = region.x + 2 * u;
    const by = region.y + 2 * u;
    p.fillRect(bx, by, textWidth + 12 * u, badgeH, meta.color);
    p.text(badgeText, bx + 6 * u, by + badgeH * 0.22, {
      size: badgeSize, color: '#ffffff', weight: 'bold',
    });
  }

  // 图例浮层（不改变坐标体系；屏幕上另有 HTML 图例时可传 legend:false）
  if (showLegend) {
    const panelW = 330 * u;
    const rowH = 24 * u;
    const panelH = rowH * 6 + 18 * u;
    const px = W - panelW - 14 * u;
    const py = 14 * u;
    p.fillRect(px, py, panelW, panelH, 'rgba(255,255,255,0.94)');
    p.strokeRect(px, py, panelW, panelH, '#c6cfdd', Math.max(1, u));
    p.text('处理区域图（坐标=原图像素）', px + 12 * u, py + 8 * u, {
      size: 15 * u, color: '#1b2433', weight: 'bold',
    });
    const rows = [
      { color: REGION_TYPES.text.color, label: `文字区 TXT · 优先 ${REGION_TYPES.text.priority}（深色化+对比增强）` },
      { color: REGION_TYPES.photo.color, label: `照片保护 PHO · 优先 ${REGION_TYPES.photo.priority}（原像素保留）` },
      { color: REGION_TYPES.keep.color, label: `不转换 KEEP · 优先 ${REGION_TYPES.keep.priority}（原像素保留）` },
      { color: '#f59e0b', label: '琥珀虚线：低对比提示瓦片' },
    ];
    rows.forEach((row, i) => {
      const ry = py + 34 * u + i * rowH;
      p.fillRect(px + 12 * u, ry + 3 * u, 16 * u, 12 * u, row.color);
      p.text(row.label, px + 36 * u, ry + 1 * u, { size: 12.5 * u, color: '#2a3547' });
    });
    const hatchY = py + 34 * u + rows.length * rowH;
    hatchRect(p, { x: px + 12 * u, y: hatchY + 3 * u, width: 16 * u, height: 12 * u }, 'rgba(23,32,48,0.30)', 4 * u, 1 * u);
    p.text('斜线：区域交叉，按优先级取胜者', px + 36 * u, hatchY, { size: 12.5 * u, color: '#2a3547' });
    p.text('规则 KEEP > PHO > TXT，同级后者优先', px + 12 * u, py + panelH - 20 * u, {
      size: 12 * u, color: '#5a6678',
    });
  }
}
