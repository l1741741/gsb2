// 零依赖 Canvas 2D 三维视图：轨道相机、透视投影、屏幕射线反投影、
// 三角网格画家算法绘制（实体 / 透视 / 线框）与测量起点-退出点-线段叠加。
// 相机与投影函数是纯数学，可在 Node 下测试；绘制函数只使用传入的 2D context。

import { add, sub, scale, dot, cross, normalize } from './math3d.js';
import { pickMesh } from './raycast.js';

export const GROUP_PALETTE = [
  '#7dd3fc', '#86efac', '#fcd34d', '#fca5a5', '#c4b5fd',
  '#f9a8d4', '#5eead4', '#fdba74', '#a5b4fc', '#f0abfc',
];

export function groupColor(group) {
  const text = String(group ?? '默认');
  let hash = 0;
  for (let i = 0; i < text.length; i += 1) {
    hash = (hash * 31 + text.charCodeAt(i)) >>> 0;
  }
  return GROUP_PALETTE[hash % GROUP_PALETTE.length];
}

export function hexToRgb(hex) {
  const m = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);
  if (!m) return [148, 163, 184];
  return [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)];
}

export function rgba(hex, alpha, light = 1) {
  const [r, g, b] = hexToRgb(hex);
  const clamp = (v) => Math.max(0, Math.min(255, Math.round(v * light)));
  return `rgba(${clamp(r)},${clamp(g)},${clamp(b)},${alpha})`;
}

// 按网格包围盒给一个初始相机（Z 轴朝上，与夹具的 Z-up 坐标约定一致）。
export function createCameraForMesh(mesh, upAxis = 'z') {
  const { min, max, diag } = mesh.bounds;
  const target = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
  return {
    yaw: -0.72,
    pitch: 0.42,
    distance: diag * 1.85,
    target,
    fov: (42 * Math.PI) / 180,
    upAxis, // 'z' | 'y'
  };
}

// 由轨道相机求眼睛位置与相机基向量。
export function cameraBasis(cam) {
  const cp = Math.cos(cam.pitch);
  const sp = Math.sin(cam.pitch);
  let offset;
  let worldUp;
  if (cam.upAxis === 'y') {
    offset = [cp * Math.sin(cam.yaw), sp, cp * Math.cos(cam.yaw)];
    worldUp = [0, 1, 0];
  } else {
    offset = [cp * Math.sin(cam.yaw), cp * Math.cos(cam.yaw), sp];
    worldUp = [0, 0, 1];
  }
  const eye = add(cam.target, scale(offset, cam.distance));
  const fwd = normalize(sub(cam.target, eye)); // 眼睛 → 目标
  const right = normalize(cross(fwd, worldUp));
  const camUp = normalize(cross(right, fwd));
  return { eye, fwd, right, up: camUp, worldUp };
}

export function focalLength(width, height, fov) {
  return (height / 2) / Math.tan(fov / 2);
}

// 世界坐标 → 画布 CSS 像素坐标（y 向下）。vz 为沿视线深度，<=0 表示在相机身后。
export function projectPoint(p, basis, width, height, fov) {
  const rel = sub(p, basis.eye);
  const vz = dot(rel, basis.fwd);
  if (vz <= 1e-9) return { x: 0, y: 0, z: vz, visible: false };
  const vx = dot(rel, basis.right);
  const vy = dot(rel, basis.up);
  const focal = focalLength(width, height, fov);
  return {
    x: width / 2 + (focal * vx) / vz,
    y: height / 2 - (focal * vy) / vz,
    z: vz,
    visible: true,
  };
}

// 画布像素 → 世界射线（用于点击拾取）。
export function screenRay(cam, basis, sx, sy, width, height) {
  const focal = focalLength(width, height, cam.fov);
  const ndcX = (sx - width / 2) / focal;
  const ndcY = -(sy - height / 2) / focal;
  const dir = normalize(add(add(scale(basis.right, ndcX), scale(basis.up, ndcY)), basis.fwd));
  return { origin: [...basis.eye], dir };
}

// 画布坐标拾取网格最近面。
export function pickAtCanvas(canvas, cam, clientX, clientY, mesh) {
  const rect = canvas.getBoundingClientRect();
  const sx = clientX - rect.left;
  const sy = clientY - rect.top;
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  const basis = cameraBasis(cam);
  const ray = screenRay(cam, basis, sx, sy, width, height);
  return pickMesh(mesh, ray.origin, ray.dir);
}

function niceStep(raw) {
  const pow = 10 ** Math.floor(Math.log10(raw));
  const n = raw / pow;
  const step = n < 1.5 ? 1 : n < 3.5 ? 2 : n < 7.5 ? 5 : 10;
  return step * pow;
}

function drawBackground(ctx, width, height) {
  const grad = ctx.createLinearGradient(0, 0, 0, height);
  grad.addColorStop(0, '#0c1826');
  grad.addColorStop(1, '#12283c');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, width, height);
}

function drawReferenceGrid(ctx, mesh, basis, width, height, cam) {
  const { min, max, diag } = mesh.bounds;
  const upAxis = cam.upAxis === 'y' ? 1 : 2;
  const floorValue = min[upAxis] - diag * 0.01;
  const axes = [0, 1, 2].filter((a) => a !== upAxis);
  const [a0, a1] = axes;
  const step = niceStep(diag / 12);
  const start0 = Math.ceil(min[a0] / step) * step;
  const start1 = Math.ceil(min[a1] / step) * step;
  ctx.lineWidth = 1;
  ctx.strokeStyle = 'rgba(125, 180, 210, 0.13)';
  ctx.beginPath();
  for (let v0 = start0; v0 <= max[a0] + step * 0.5; v0 += step) {
    const pA = [0, 0, 0]; const pB = [0, 0, 0];
    pA[upAxis] = floorValue; pB[upAxis] = floorValue;
    pA[a0] = v0; pA[a1] = min[a1];
    pB[a0] = v0; pB[a1] = max[a1];
    const sA = projectPoint(pA, basis, width, height, cam.fov);
    const sB = projectPoint(pB, basis, width, height, cam.fov);
    if (sA.visible && sB.visible) { ctx.moveTo(sA.x, sA.y); ctx.lineTo(sB.x, sB.y); }
  }
  for (let v1 = start1; v1 <= max[a1] + step * 0.5; v1 += step) {
    const pA = [0, 0, 0]; const pB = [0, 0, 0];
    pA[upAxis] = floorValue; pB[upAxis] = floorValue;
    pA[a1] = v1; pA[a0] = min[a0];
    pB[a1] = v1; pB[a0] = max[a0];
    const sA = projectPoint(pA, basis, width, height, cam.fov);
    const sB = projectPoint(pB, basis, width, height, cam.fov);
    if (sA.visible && sB.visible) { ctx.moveTo(sA.x, sA.y); ctx.lineTo(sB.x, sB.y); }
  }
  ctx.stroke();
}

const LIGHT_DIR = normalize([-0.45, -0.55, 0.75]);

function faceShade(face, centroid, basis, mode) {
  const toEye = normalize(sub(basis.eye, centroid));
  const facing = dot(face.normal, toEye);
  const diffuse = Math.max(0, dot(face.normal, LIGHT_DIR));
  if (mode === 'solid') {
    // 实体模式背面剔除（闭合网格）。
    if (facing <= -0.02) return null;
    return 0.52 + 0.42 * diffuse + 0.12 * Math.max(0, facing);
  }
  // 透视/线框用双面光照，避免内腔面过暗。
  return 0.55 + 0.38 * diffuse + 0.1 * Math.abs(facing);
}

function drawMeshFaces(ctx, mesh, basis, width, height, cam, options) {
  const mode = options.mode ?? 'xray';
  const showEdges = options.edges !== false;
  const list = [];
  for (const face of mesh.faces) {
    if (face.area2 === 0) continue;
    const [a, b, c] = face.v.map((vi) => mesh.vertices[vi]);
    const sa = projectPoint(a, basis, width, height, cam.fov);
    const sb = projectPoint(b, basis, width, height, cam.fov);
    const sc = projectPoint(c, basis, width, height, cam.fov);
    if (!sa.visible || !sb.visible || !sc.visible) continue;
    const centroid = [(a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3, (a[2] + b[2] + c[2]) / 3];
    const shade = faceShade(face, centroid, basis, mode);
    if (shade === null) continue;
    list.push({ face, sa, sb, sc, depth: (sa.z + sb.z + sc.z) / 3, shade });
  }
  // 画家算法：远的先画。
  list.sort((p, q) => q.depth - p.depth);

  for (const item of list) {
    const { face, sa, sb, sc, shade } = item;
    const color = groupColor(face.group);
    ctx.beginPath();
    ctx.moveTo(sa.x, sa.y);
    ctx.lineTo(sb.x, sb.y);
    ctx.lineTo(sc.x, sc.y);
    ctx.closePath();
    if (mode === 'wire') {
      ctx.fillStyle = 'rgba(10,20,30,0.25)';
      ctx.fill();
      ctx.strokeStyle = rgba(color, 0.95);
      ctx.lineWidth = 1.1;
      ctx.stroke();
      continue;
    }
    const alpha = mode === 'xray' ? 0.20 : 1;
    ctx.fillStyle = rgba(color, alpha, shade);
    ctx.fill();
    if (showEdges) {
      ctx.strokeStyle = mode === 'xray' ? 'rgba(190,225,245,0.30)' : 'rgba(8,18,28,0.55)';
      ctx.lineWidth = mode === 'xray' ? 0.8 : 1;
      ctx.stroke();
    }
  }
}

function drawDiamond(ctx, x, y, r, fill, stroke = '#ffffff') {
  ctx.beginPath();
  ctx.moveTo(x, y - r);
  ctx.lineTo(x + r, y);
  ctx.lineTo(x, y + r);
  ctx.lineTo(x - r, y);
  ctx.closePath();
  ctx.fillStyle = fill;
  ctx.fill();
  ctx.lineWidth = 1.6;
  ctx.strokeStyle = stroke;
  ctx.stroke();
}

function drawCircle(ctx, x, y, r, fill, stroke = '#0b1622') {
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fillStyle = fill;
  ctx.fill();
  ctx.lineWidth = 1.6;
  ctx.strokeStyle = stroke;
  ctx.stroke();
}

function drawPillLabel(ctx, text, x, y, color) {
  ctx.font = '600 12px ui-sans-serif, system-ui, "PingFang SC", "Microsoft YaHei", sans-serif';
  const metrics = ctx.measureText(text);
  const padX = 7; const h = 20;
  const w = metrics.width + padX * 2;
  let lx = x + 10;
  let ly = y - h - 8;
  if (lx + w > ctx.canvas.clientWidth - 8) lx = x - w - 10;
  if (ly < 8) ly = y + 12;
  ctx.beginPath();
  ctx.roundRect(lx, ly, w, h, 6);
  ctx.fillStyle = 'rgba(8,18,28,0.88)';
  ctx.fill();
  ctx.strokeStyle = color;
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.fillStyle = '#eef6fc';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, lx + padX, ly + h / 2 + 0.5);
}

function drawArrow2D(ctx, from, to, color) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const len = Math.hypot(dx, dy);
  if (len < 4) return;
  const ux = dx / len; const uy = dy / len;
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(from.x, from.y);
  ctx.lineTo(to.x, to.y);
  ctx.stroke();
  const head = 7;
  ctx.beginPath();
  ctx.moveTo(to.x, to.y);
  ctx.lineTo(to.x - ux * head + -uy * head * 0.45, to.y - uy * head + ux * head * 0.45);
  ctx.lineTo(to.x - ux * head + uy * head * 0.45, to.y - uy * head - ux * head * 0.45);
  ctx.closePath();
  ctx.fill();
}

function drawRecordOverlays(ctx, view) {
  const { records, basis, width, height, cam, mesh, selectedRowId, now = 0 } = view;
  const diag = mesh.bounds.diag;
  // 先画线段，再画点，保证标记清晰。
  ctx.lineCap = 'round';
  for (const r of records) {
    if (!r.point) continue;
    const s = projectPoint(r.point, basis, width, height, cam.fov);
    if (!s.visible) continue;
    const color = r.color ?? '#f5b544';
    const selected = r.rowId === selectedRowId;
    const labeled = selected || r.showLabel;

    if (r.status === 'measured' && r.exitPoint && Number.isFinite(r.distance)) {
      const q = projectPoint(r.exitPoint, basis, width, height, cam.fov);
      if (q.visible) {
        // 光晕 + 主线。
        ctx.strokeStyle = color;
        ctx.globalAlpha = selected ? 0.28 : 0.16;
        ctx.lineWidth = selected ? 8 : 6;
        ctx.beginPath(); ctx.moveTo(s.x, s.y); ctx.lineTo(q.x, q.y); ctx.stroke();
        ctx.globalAlpha = 1;
        ctx.strokeStyle = color;
        ctx.lineWidth = selected ? 3 : 2.2;
        ctx.beginPath(); ctx.moveTo(s.x, s.y); ctx.lineTo(q.x, q.y); ctx.stroke();
        if (r.hitKind === 'edge' || r.hitKind === 'vertex') {
          ctx.beginPath();
          ctx.arc(q.x, q.y, selected ? 11 : 9, 0, Math.PI * 2);
          ctx.strokeStyle = '#ffd166';
          ctx.lineWidth = 1.6;
          ctx.setLineDash([3, 3]);
          ctx.stroke();
          ctx.setLineDash([]);
        }
        drawDiamond(ctx, q.x, q.y, selected ? 7 : 5.5, color);
        if (selected) {
          const pulse = 10 + 2.5 * Math.sin(now / 280);
          ctx.beginPath();
          ctx.arc(q.x, q.y, pulse, 0, Math.PI * 2);
          ctx.strokeStyle = 'rgba(255,255,255,0.75)';
          ctx.lineWidth = 1.4;
          ctx.stroke();
        }
      }
    } else if (r.direction) {
      // 无首击：沿向内方向画一段虚线，提示射线逸出方向。
      const end = add(r.point, scale(r.direction, diag * 0.16));
      const e = projectPoint(end, basis, width, height, cam.fov);
      if (e.visible) {
        ctx.strokeStyle = 'rgba(148,163,184,0.85)';
        ctx.lineWidth = 1.8;
        ctx.setLineDash([6, 5]);
        ctx.beginPath(); ctx.moveTo(s.x, s.y); ctx.lineTo(e.x, e.y); ctx.stroke();
        ctx.setLineDash([]);
      }
    }

    // 采样起点标记（不可用为灰底叉，其余为绿色圆点）。
    if (r.trust === 'unavailable' || r.status !== 'measured') {
      drawCircle(ctx, s.x, s.y, selected ? 6 : 4.5, '#94a3b8');
      ctx.strokeStyle = '#e2e8f0';
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.moveTo(s.x - 3, s.y - 3); ctx.lineTo(s.x + 3, s.y + 3);
      ctx.moveTo(s.x + 3, s.y - 3); ctx.lineTo(s.x - 3, s.y + 3);
      ctx.stroke();
      if (selected) {
        ctx.beginPath();
        ctx.arc(s.x, s.y, 11 + 2 * Math.sin(now / 280), 0, Math.PI * 2);
        ctx.strokeStyle = 'rgba(203,213,225,0.85)';
        ctx.lineWidth = 1.6;
        ctx.stroke();
      }
    } else {
      drawCircle(ctx, s.x, s.y, selected ? 6 : 4.5, '#34d399');
      if (selected) {
        ctx.beginPath();
        ctx.arc(s.x, s.y, 11 + 2 * Math.sin(now / 280), 0, Math.PI * 2);
        ctx.strokeStyle = 'rgba(52,211,153,0.8)';
        ctx.lineWidth = 1.6;
        ctx.stroke();
      }
    }

    // 选中点 / 被要求标注的点：方向箭头与文字标签。
    if (labeled && r.direction) {
      const tip = add(r.point, scale(r.direction, diag * 0.07));
      const t = projectPoint(tip, basis, width, height, cam.fov);
      if (t.visible) drawArrow2D(ctx, s, t, r.trust === 'unavailable' ? '#cbd5e1' : '#e8f6ff');
    }
    if (labeled) {
      const unit = r.unit ?? '';
      const text = r.status === 'measured' && Number.isFinite(r.distance)
        ? `${r.rowId ?? ''} ${r.label ? `${r.label} · ` : ''}${r.distance.toFixed(2)} ${unit}`.trim()
        : `${r.rowId ?? ''} ${r.label ?? '无可靠结果'}`.trim();
      const anchor = r.status === 'measured' && r.exitPoint
        ? projectPoint(r.exitPoint, basis, width, height, cam.fov)
        : s;
      drawPillLabel(ctx, text, anchor.x, anchor.y, color);
    }
  }
}

function drawGizmo(ctx, basis, width, height) {
  const origin = { x: 58, y: height - 58 };
  const axes = [
    { w: [1, 0, 0], label: 'X', color: '#f87171' },
    { w: [0, 1, 0], label: 'Y', color: '#4ade80' },
    { w: [0, 0, 1], label: 'Z', color: '#60a5fa' },
  ];
  ctx.font = '700 12px ui-sans-serif, system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (const ax of axes) {
    const dx = dot(ax.w, basis.right);
    const dy = -dot(ax.w, basis.up);
    const len = Math.hypot(dx, dy) || 1;
    const ex = origin.x + (dx / len) * 30;
    const ey = origin.y + (dy / len) * 30;
    ctx.strokeStyle = ax.color;
    ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(origin.x, origin.y); ctx.lineTo(ex, ey); ctx.stroke();
    ctx.fillStyle = ax.color;
    ctx.fillText(ax.label, origin.x + (dx / len) * 42, origin.y + (dy / len) * 42);
  }
  drawCircle(ctx, origin.x, origin.y, 3, '#cbd5e1', '#0b1622');
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
}

function drawScaleBar(ctx, mesh, basis, width, height, cam) {
  const targetDepth = cam.distance;
  const worldPerPixel = (2 * targetDepth * Math.tan(cam.fov / 2)) / height;
  const targetPx = 96;
  const length = niceStep(worldPerPixel * targetPx);
  const px = length / worldPerPixel;
  const x0 = width - 18 - px;
  const y = height - 26;
  ctx.strokeStyle = 'rgba(226,232,240,0.85)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(x0, y - 5); ctx.lineTo(x0, y); ctx.lineTo(x0 + px, y); ctx.lineTo(x0 + px, y - 5);
  ctx.stroke();
  ctx.fillStyle = 'rgba(226,232,240,0.9)';
  ctx.font = '600 11px ui-sans-serif, system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText(`${length} ${mesh.unit}`, x0 + px / 2, y - 9);
  ctx.textAlign = 'left';
}

// 主绘制入口。view:
// { mesh, records(带 color/rowId/showLabel), selectedRowId, camera, options, now }
export function renderView(ctx, view) {
  const { canvas, mesh, camera: cam, options = {} } = view;
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (width === 0 || height === 0) return;
  const dpr = view.dpr ?? (typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1);
  const backingW = Math.round(width * dpr);
  const backingH = Math.round(height * dpr);
  if (canvas.width !== backingW || canvas.height !== backingH) {
    canvas.width = backingW;
    canvas.height = backingH;
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);

  drawBackground(ctx, width, height);
  const basis = cameraBasis(cam);
  if (options.grid !== false) drawReferenceGrid(ctx, mesh, basis, width, height, cam);
  drawMeshFaces(ctx, mesh, basis, width, height, cam, options);
  drawRecordOverlays(ctx, { ...view, cam, basis, width, height });
  drawGizmo(ctx, basis, width, height);
  drawScaleBar(ctx, mesh, basis, width, height, cam);
}
