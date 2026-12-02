// 蜂巢棋盘渲染：轴坐标 <-> 像素，纯绘制工具，不持有游戏状态。

import { DIRECTIONS, key, lineCells, normalizeDir } from './hex.js';

const SQRT3 = Math.sqrt(3);

export function hexToPixel(q, r, size) {
  return {
    x: size * SQRT3 * (q + r / 2),
    y: size * 1.5 * r,
  };
}

export function pixelToHex(x, y, size) {
  const q = (SQRT3 / 3 * x - y / 3) / size;
  const r = (2 / 3 * y) / size;
  return cubeRound(q, r);
}

function cubeRound(q, r) {
  const x = q;
  const z = r;
  const y = -q - r;
  let rx = Math.round(x);
  let ry = Math.round(y);
  let rz = Math.round(z);
  const dx = Math.abs(rx - x);
  const dy = Math.abs(ry - y);
  const dz = Math.abs(rz - z);
  if (dx > dy && dx > dz) rx = -ry - rz;
  else if (dy > dz) ry = -rx - rz;
  else rz = -rx - ry;
  return { q: rx || 0, r: rz || 0 };
}

// pointy-top 六边形顶点（相对中心）。
export function hexCorners(cx, cy, size) {
  const corners = [];
  for (let i = 0; i < 6; i += 1) {
    const angle = Math.PI / 180 * (60 * i - 30);
    corners.push({ x: cx + size * Math.cos(angle), y: cy + size * Math.sin(angle) });
  }
  return corners;
}

export function traceHex(ctx, cx, cy, size) {
  const corners = hexCorners(cx, cy, size);
  ctx.beginPath();
  ctx.moveTo(corners[0].x, corners[0].y);
  for (let i = 1; i < corners.length; i += 1) ctx.lineTo(corners[i].x, corners[i].y);
  ctx.closePath();
}

// 计算棋盘包围盒，供居中与缩放使用。
export function boardBounds(level, size) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const cell of level.floor) {
    const { x, y } = hexToPixel(cell.q, cell.r, size);
    minX = Math.min(minX, x - size);
    maxX = Math.max(maxX, x + size);
    minY = Math.min(minY, y - size);
    maxY = Math.max(maxY, y + size);
  }
  return { minX, minY, maxX, maxY, width: maxX - minX, height: maxY - minY };
}

export const DIR_ANGLE = (dir) => normalizeDir(dir) * Math.PI / 3;

// 画传送带箭头（方向编号与像素角度一致：d0 朝右，编号递增视觉逆时针）。
export function drawConveyorArrow(ctx, cx, cy, size, dir) {
  const angle = DIR_ANGLE(dir);
  const arm = size * 0.32;
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(-angle); // 画布 y 向下，角度取负
  ctx.beginPath();
  ctx.moveTo(-arm, 0);
  ctx.lineTo(arm, 0);
  ctx.moveTo(arm * 0.4, -arm * 0.45);
  ctx.lineTo(arm, 0);
  ctx.lineTo(arm * 0.4, arm * 0.45);
  ctx.stroke();
  ctx.restore();
}

export { DIRECTIONS, key, lineCells };
