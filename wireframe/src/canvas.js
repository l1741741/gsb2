// Canvas 2D 预览渲染。坐标空间与 SVG 导出完全一致：
// 逻辑 1200×800，按 contain 映射到画布 CSS 尺寸，线宽/虚线均以逻辑单位指定。

import { LOGICAL_WIDTH, LOGICAL_HEIGHT, distanceToSegment } from './drawing.js';

export function getViewTransform(canvas) {
  const cssW = canvas.clientWidth || LOGICAL_WIDTH;
  const cssH = canvas.clientHeight || LOGICAL_HEIGHT;
  const scale = Math.min(cssW / LOGICAL_WIDTH, cssH / LOGICAL_HEIGHT);
  const ox = (cssW - LOGICAL_WIDTH * scale) / 2;
  const oy = (cssH - LOGICAL_HEIGHT * scale) / 2;
  return { cssW, cssH, scale, ox, oy };
}

export function eventToLogical(canvas, clientX, clientY) {
  const rect = canvas.getBoundingClientRect();
  const t = getViewTransform(canvas);
  return {
    x: (clientX - rect.left - t.ox) / t.scale,
    y: (clientY - rect.top - t.oy) / t.scale,
  };
}

function strokeSegment(ctx, s, style) {
  ctx.beginPath();
  ctx.moveTo(s.x1, s.y1);
  ctx.lineTo(s.x2, s.y2);
  ctx.strokeStyle = style.color;
  ctx.lineWidth = style.width;
  ctx.globalAlpha = style.opacity !== undefined ? style.opacity : 1;
  ctx.setLineDash(style.dash ? style.dash.split(/\s+/).map(Number) : []);
  ctx.lineCap = 'round';
  ctx.stroke();
}

/**
 * 绘制当前 drawing。selectedEdgeId 非空时叠加选中高亮。
 * 绘制顺序与 SVG 分组顺序一致：遮挡虚线 -> 三角分割线 -> 折边 -> 轮廓。
 */
export function paintCanvas(canvas, drawing, selectedEdgeId = null) {
  const ctx = canvas.getContext('2d');
  const dpr = Math.max(1, window.devicePixelRatio || 1);
  const t = getViewTransform(canvas);
  const targetW = Math.round(t.cssW * dpr);
  const targetH = Math.round(t.cssH * dpr);
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.globalAlpha = 1;
  ctx.setLineDash([]);
  // 纸面背景（与产品页矢量图的浅色底一致；SVG 导出默认透明）。
  ctx.fillStyle = '#f6f4ee';
  ctx.fillRect(0, 0, t.cssW, t.cssH);

  ctx.translate(t.ox, t.oy);
  ctx.scale(t.scale, t.scale);

  const st = drawing.options.style;
  const order = [
    { segs: drawing.segments.filter((s) => s.hidden), style: st.hidden },
    { segs: drawing.segments.filter((s) => !s.hidden && s.kind === 'mesh'), style: st.mesh },
    { segs: drawing.segments.filter((s) => !s.hidden && s.kind === 'crease'), style: st.crease },
    { segs: drawing.segments.filter((s) => !s.hidden && s.kind === 'outline'), style: st.outline },
  ];
  for (const group of order) {
    for (const s of group.segs) strokeSegment(ctx, s, group.style);
  }

  if (selectedEdgeId !== null && selectedEdgeId !== undefined) {
    const sel = drawing.segments.filter((s) => s.edgeId === selectedEdgeId);
    if (sel.length) {
      ctx.setLineDash([]);
      ctx.globalAlpha = 0.4;
      ctx.strokeStyle = '#f59e0b';
      ctx.lineWidth = 7;
      ctx.lineCap = 'round';
      for (const s of sel) {
        ctx.beginPath();
        ctx.moveTo(s.x1, s.y1);
        ctx.lineTo(s.x2, s.y2);
        ctx.stroke();
      }
      ctx.globalAlpha = 0.95;
      ctx.strokeStyle = '#d97706';
      ctx.lineWidth = 2;
      for (const s of sel) {
        ctx.beginPath();
        ctx.moveTo(s.x1, s.y1);
        ctx.lineTo(s.x2, s.y2);
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    }
  }
}

/** 在逻辑坐标中做命中测试，返回最近的 segment 与距离。 */
export function pickSegment(drawing, lx, ly, threshold = 9) {
  let best = null;
  let bestD = threshold;
  for (const s of drawing.segments) {
    const d = distanceToSegment(lx, ly, s);
    if (d < bestD) {
      bestD = d;
      best = s;
    }
  }
  return best;
}
