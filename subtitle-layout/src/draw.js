// 纯 Canvas 2D 绘制：输入来自位置单回读（frameFromSheet）或引擎（frameAt），
// 保证“预览所见”与“位置单所记”是同一份矩形与分行数据。
//
// 本模块不读取 DOM、不读取文件，只操作传入的 CanvasRenderingContext2D，
// 因此可以在 Node 测试里用录制 context 校验绘制契约。

import { canvasFont } from './metrics.js';

const COLORS = {
  background: '#101923',
  safe: 'rgba(126, 200, 255, 0.10)',
  safeStroke: 'rgba(126, 200, 255, 0.55)',
  zone: 'rgba(247, 105, 97, 0.22)',
  zoneStroke: 'rgba(247, 105, 97, 0.95)',
  box: 'rgba(20, 32, 44, 0.78)',
  boxStroke: '#7dd3fc',
  boxStrokeConflict: '#f87171',
  text: '#f8fafc',
  label: '#fecaca',
  conflict: '#fecaca',
};

function roundedRectPath(ctx, rect, radius) {
  const r = Math.min(radius, rect.width / 2, rect.height / 2);
  ctx.beginPath();
  ctx.moveTo(rect.x + r, rect.y);
  ctx.arcTo(rect.x + rect.width, rect.y, rect.x + rect.width, rect.y + rect.height, r);
  ctx.arcTo(rect.x + rect.width, rect.y + rect.height, rect.x, rect.y + rect.height, r);
  ctx.arcTo(rect.x, rect.y + rect.height, rect.x, rect.y, r);
  ctx.arcTo(rect.x, rect.y, rect.x + rect.width, rect.y, r);
  ctx.closePath();
}

function drawRect(ctx, rect, fill, stroke, lineWidth = 2) {
  ctx.fillStyle = fill;
  ctx.fillRect(rect.x, rect.y, rect.width, rect.height);
  if (stroke) {
    ctx.strokeStyle = stroke;
    ctx.lineWidth = lineWidth;
    ctx.strokeRect(rect.x, rect.y, rect.width, rect.height);
  }
}

// frame: { t, activeZones, visible, safe, canvas, font, metrics? }
export function drawFrame(ctx, frame, options = {}) {
  const { canvas, safe } = frame;
  const font = frame.font ?? options.font;
  const metrics = frame.metrics ?? options.metrics
    ?? { boxPaddingX: 24, boxPaddingY: 12, lineGap: 4 };

  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = COLORS.background;
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  // 安全区。
  drawRect(ctx, safe, COLORS.safe, COLORS.safeStroke, 2);

  // 当前生效禁放区（半开区间已由 frame 层过滤）。
  for (const zone of frame.activeZones) {
    drawRect(ctx, zone.rect, COLORS.zone, COLORS.zoneStroke, 2);
    ctx.font = canvasFont({ ...font, fontPx: Math.max(16, Math.round(font.fontPx * 0.62)) });
    ctx.fillStyle = COLORS.label;
    ctx.textBaseline = 'top';
    ctx.textAlign = 'left';
    ctx.fillText(zone.label, zone.rect.x + 8, zone.rect.y + 6);
  }

  // 当前字幕。
  for (const item of frame.visible) {
    if (item.rect === null) {
      drawConflictBadge(ctx, item, frame, font, metrics);
      continue;
    }
    const conflict = item.conflicts && item.conflicts.length > 0;
    roundedRectPath(ctx, item.rect, 10);
    ctx.fillStyle = COLORS.box;
    ctx.fill();
    ctx.strokeStyle = conflict ? COLORS.boxStrokeConflict : COLORS.boxStroke;
    ctx.lineWidth = 2;
    ctx.stroke();

    ctx.font = canvasFont(font);
    ctx.fillStyle = COLORS.text;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    const textTop = item.rect.y + metrics.boxPaddingY;
    const textLeft = item.rect.x + metrics.boxPaddingX;
    item.displayLines.forEach((line, i) => {
      ctx.fillText(line, textLeft, textTop + i * (item.lineHeight + metrics.lineGap));
    });
  }
}

// 无可用位置的字幕：在安全区顶部画红色诊断条，列出冲突对象，不缩字号硬塞。
function drawConflictBadge(ctx, item, frame, font, metrics) {
  const targets = (item.conflicts ?? []).map((c) => (
    c.kind === 'zone' ? `禁放区「${c.label}」` : `字幕 #${c.index}`
  )).join('、') || '未知冲突';
  const badgeFont = { ...font, fontPx: Math.max(16, Math.round(font.fontPx * 0.7)) };
  ctx.font = canvasFont(badgeFont);
  const message = `#${item.index} 无可用位置，冲突：${targets}`;
  const textWidth = ctx.measureText(message).width;
  const rect = {
    x: frame.safe.x + metrics.boxPaddingX,
    y: frame.safe.y + metrics.boxPaddingY,
    width: Math.min(frame.safe.width - metrics.boxPaddingX * 2,
      Math.ceil(textWidth) + metrics.boxPaddingX * 2),
    height: badgeFont.fontPx * 1.8,
  };
  drawRect(ctx, rect, 'rgba(127, 29, 29, 0.85)', COLORS.boxStrokeConflict, 2);
  ctx.fillStyle = COLORS.conflict;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  ctx.fillText(message, rect.x + metrics.boxPaddingX, rect.y + rect.height / 2);
}

export const previewColors = COLORS;
