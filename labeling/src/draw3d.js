// Canvas 2D 三维绘制：三角面画家算法、锚点标记与引线。
// 不使用 WebGL，全部通过路径填充模拟。

import { toCameraSpace } from './math3d.js';

// 简易着色：按面法线与灯光夹角调整亮度，输出 rgb 字符串。
const LIGHT_DIR = (() => {
  const v = { x: -0.35, y: 0.75, z: 0.55 };
  const len = Math.hypot(v.x, v.y, v.z);
  return { x: v.x / len, y: v.y / len, z: v.z / len };
})();

function shade(hexColor, normal) {
  const r = parseInt(hexColor.slice(1, 3), 16);
  const g = parseInt(hexColor.slice(3, 5), 16);
  const b = parseInt(hexColor.slice(5, 7), 16);
  const lambert = Math.max(0, normal.x * LIGHT_DIR.x + normal.y * LIGHT_DIR.y + normal.z * LIGHT_DIR.z);
  const factor = 0.55 + lambert * 0.5; // 环境光 0.55 + 漫反射
  return `rgb(${Math.min(255, Math.round(r * factor))},${Math.min(255, Math.round(g * factor))},${Math.min(255, Math.round(b * factor))})`;
}

function projectVertex(point, camera, view, aspect, viewport) {
  const c = toCameraSpace(point, camera);
  if (c.z <= 0.05) return null;
  let ndcX;
  let ndcY;
  if (view.mode === 'orthographic') {
    ndcX = c.x / (view.orthoHalfHeight * aspect);
    ndcY = c.y / view.orthoHalfHeight;
  } else {
    const f = 1 / Math.tan(view.fovY / 2);
    ndcX = (f * c.x) / (aspect * c.z);
    ndcY = (f * c.y) / c.z;
  }
  return {
    x: (ndcX * 0.5 + 0.5) * viewport.width,
    y: (1 - (ndcY * 0.5 + 0.5)) * viewport.height,
    depth: c.z,
  };
}

// 绘制全部三角面，远的先画、近的后画；背面剔除。
export function drawMesh(ctx, triangles, camera, view, aspect, viewport) {
  const projected = [];
  for (const triangle of triangles) {
    const pa = projectVertex(triangle.a, camera, view, aspect, viewport);
    const pb = projectVertex(triangle.b, camera, view, aspect, viewport);
    const pc = projectVertex(triangle.c, camera, view, aspect, viewport);
    if (!pa || !pb || !pc) continue;
    // 背面剔除：屏幕空间绕向（Canvas 的 y 向下，符号与数学坐标相反）。
    const cross2 = (pb.x - pa.x) * (pc.y - pa.y) - (pb.y - pa.y) * (pc.x - pa.x);
    if (cross2 >= 0) continue;
    const avgDepth = (pa.depth + pb.depth + pc.depth) / 3;
    projected.push({ triangle, pa, pb, pc, avgDepth });
  }
  projected.sort((a, b) => b.avgDepth - a.avgDepth);

  for (const item of projected) {
    const { triangle, pa, pb, pc } = item;
    ctx.beginPath();
    ctx.moveTo(pa.x, pa.y);
    ctx.lineTo(pb.x, pb.y);
    ctx.lineTo(pc.x, pc.y);
    ctx.closePath();
    ctx.fillStyle = shade(triangle.color, triangle.normal);
    ctx.fill();
    ctx.strokeStyle = 'rgba(20, 36, 48, 0.35)';
    ctx.lineWidth = 1;
    ctx.stroke();
  }
}

// 锚点圆点：可见为强调色，其余为灰色空心。
export function drawAnchorMarker(ctx, screen, { highlighted = false, visible = true } = {}) {
  if (!screen) return;
  ctx.save();
  ctx.beginPath();
  ctx.arc(screen.x, screen.y, highlighted ? 7 : 4.5, 0, Math.PI * 2);
  if (visible) {
    ctx.fillStyle = highlighted ? '#ffb347' : '#ffd166';
    ctx.fill();
    ctx.strokeStyle = '#7a4e00';
  } else {
    ctx.fillStyle = 'rgba(120, 134, 148, 0.35)';
    ctx.fill();
    ctx.strokeStyle = 'rgba(200, 210, 220, 0.7)';
  }
  ctx.lineWidth = highlighted ? 2.5 : 1.5;
  ctx.stroke();
  ctx.restore();
}

// 引线：锚点 -> 一小段肘线 -> 标签连接点。
export function drawLeader(ctx, anchorScreen, labelPoint, side, { highlighted = false } = {}) {
  const elbowX = side === 'left'
    ? Math.min(labelPoint.x - 14, anchorScreen.x - 18)
    : Math.max(labelPoint.x + 14, anchorScreen.x + 18);
  const elbowY = labelPoint.y;
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(anchorScreen.x, anchorScreen.y);
  ctx.lineTo(elbowX, elbowY);
  ctx.lineTo(labelPoint.x, labelPoint.y);
  ctx.strokeStyle = highlighted ? '#ffb347' : 'rgba(230, 238, 245, 0.85)';
  ctx.lineWidth = highlighted ? 2.2 : 1.3;
  ctx.setLineDash([]);
  ctx.stroke();
  // 锚点端的小圆点
  ctx.beginPath();
  ctx.arc(anchorScreen.x, anchorScreen.y, 2.6, 0, Math.PI * 2);
  ctx.fillStyle = highlighted ? '#ffb347' : 'rgba(230, 238, 245, 0.9)';
  ctx.fill();
  ctx.restore();
}
