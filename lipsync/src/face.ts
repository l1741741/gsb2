import type { PoseBlend } from './types.js';

export interface FacePalette {
  skin: string;
  skinEdge: string;
  feature: string;
  mouth: string;
  lock: string;
  background: string;
}

export const DEFAULT_PALETTE: FacePalette = {
  skin: '#f3d6b8',
  skinEdge: '#b98d66',
  feature: '#2c3e50',
  mouth: '#8e3b46',
  lock: '#c0392b',
  background: '#f7f4ee',
};

export interface FaceLayout {
  centerX: number;
  centerY: number;
  faceRadius: number;
}

/**
 * 自带的简单示意口型：用一个椭圆嘴表示混合后的姿势。
 * 宽由 width 决定，竖向开度由 openness 决定，rounded 收窄并压圆嘴角。
 * 合唇锁窗内画成一条完全闭合的线（openness 已被采样器置 0）。
 */
export function drawFace(
  ctx: CanvasRenderingContext2D,
  blend: PoseBlend,
  layout: FaceLayout,
  palette: FacePalette = DEFAULT_PALETTE,
): void {
  const { centerX: cx, centerY: cy, faceRadius: r } = layout;

  ctx.fillStyle = palette.background;
  ctx.fillRect(0, 0, cx * 2, cy * 2);

  // 脸
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fillStyle = palette.skin;
  ctx.fill();
  ctx.lineWidth = 3;
  ctx.strokeStyle = palette.skinEdge;
  ctx.stroke();

  // 眼睛（固定，示意即可）
  ctx.fillStyle = palette.feature;
  ctx.beginPath();
  ctx.arc(cx - r * 0.36, cy - r * 0.22, r * 0.075, 0, Math.PI * 2);
  ctx.arc(cx + r * 0.36, cy - r * 0.22, r * 0.075, 0, Math.PI * 2);
  ctx.fill();

  drawMouth(ctx, blend, layout, palette);

  if (blend.closureLocked) {
    ctx.fillStyle = palette.lock;
    ctx.font = `${Math.round(r * 0.22)}px sans-serif`;
    ctx.textAlign = 'left';
    ctx.fillText('闭唇锁', cx - r * 0.95, cy - r * 0.78);
  }
}

function drawMouth(
  ctx: CanvasRenderingContext2D,
  blend: PoseBlend,
  layout: FaceLayout,
  palette: FacePalette,
): void {
  const { centerX: cx, centerY: cy, faceRadius: r } = layout;
  const mouthY = cy + r * 0.28;
  const halfWidth = r * (0.18 + 0.3 * blend.width) * (1 - 0.35 * blend.rounded);
  const openH = r * 0.62 * blend.openness;
  const halfHeight = Math.max(openH / 2, blend.openness <= 0.001 ? 0 : r * 0.02);

  ctx.save();
  ctx.translate(cx, mouthY);
  ctx.lineWidth = 3;
  ctx.strokeStyle = palette.mouth;
  ctx.fillStyle = palette.mouth;

  if (blend.openness <= 0.001) {
    // 完全闭口：一条直线
    ctx.beginPath();
    ctx.moveTo(-halfWidth, 0);
    ctx.lineTo(halfWidth, 0);
    ctx.stroke();
  } else {
    ctx.beginPath();
    ctx.ellipse(0, 0, halfWidth, halfHeight, 0, 0, Math.PI * 2);
    ctx.globalAlpha = 0.85;
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.stroke();
  }
  ctx.restore();
}

/** 画各 viseme 的权重条。 */
export function drawWeightBars(
  ctx: CanvasRenderingContext2D,
  keys: string[],
  weights: Record<string, number>,
  x: number,
  y: number,
  width: number,
  rowHeight = 22,
): void {
  ctx.font = '12px sans-serif';
  ctx.textAlign = 'left';
  keys.forEach((key, i) => {
    const rowY = y + i * rowHeight;
    const w = weights[key] ?? 0;
    ctx.fillStyle = '#333';
    ctx.fillText(key, x, rowY + 12);
    ctx.fillStyle = '#e2e2e2';
    ctx.fillRect(x + 56, rowY, width - 56, 14);
    ctx.fillStyle = w >= 1 ? '#c0392b' : '#2e86c1';
    ctx.fillRect(x + 56, rowY, (width - 56) * Math.min(1, w), 14);
    ctx.fillStyle = '#333';
    ctx.fillText(w.toFixed(3), x + width + 6, rowY + 12);
  });
}
