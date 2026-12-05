/**
 * 地面轨迹 Canvas 2D 绘制：网格、根/双脚世界轨迹、当前时刻姿态标记、
 * 锚点/目标落点/冲突几何。所有绘制只读 GroundModel，不持有状态，
 * 因此拖时间条与顺播在同一 t 下画出完全相同的画面。
 */

import type { FootId, Vec2 } from './math.ts';
import type { Frame } from './session.ts';
import { niceGridStep, type GroundModel } from './trajectory.ts';

export interface GroundLayerVisibility {
  source: boolean;
  target: boolean;
  plain: boolean;
  locked: boolean;
  diagnostics: boolean;
}

export const DEFAULT_GROUND_LAYERS: GroundLayerVisibility = {
  source: true,
  target: true,
  plain: true,
  locked: true,
  diagnostics: true,
};

export const GROUND_COLORS = {
  background: '#0d1b28',
  gridMinor: '#183044',
  gridMajor: '#22445c',
  axis: '#3d6480',
  gridLabel: '#6f8ca3',
  sourceRoot: '#5aa9ff',
  sourceFootL: '#8fc6ff',
  sourceFootR: '#5f93d6',
  targetRoot: '#ffb454',
  targetFootL: '#ffd08a',
  targetFootR: '#e09a3d',
  plainRoot: '#ff5d6c',
  plainFootL: '#ff8a95',
  plainFootR: '#d94858',
  lockedRoot: '#3ddc97',
  lockedFootL: '#7ef0c0',
  lockedFootR: '#2bb67f',
  anchor: '#ffd166',
  landing: '#c792ea',
  conflict: '#ff3b5c',
  text: '#e7eef4',
  textDim: '#9fb4c7',
} as const;

type Ctx = CanvasRenderingContext2D;

function tracePath(ctx: Ctx, points: Vec2[], toScreen: (p: Vec2) => Vec2): void {
  if (points.length === 0) return;
  ctx.beginPath();
  for (let i = 0; i < points.length; i += 1) {
    const s = toScreen(points[i]);
    if (i === 0) ctx.moveTo(s.x, s.y);
    else ctx.lineTo(s.x, s.y);
  }
}

function strokeTrack(
  ctx: Ctx,
  points: Vec2[],
  toScreen: (p: Vec2) => Vec2,
  color: string,
  width: number,
  options: { alpha?: number; dash?: number[] } = {},
): void {
  if (points.length < 2) return;
  ctx.save();
  ctx.globalAlpha = options.alpha ?? 1;
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  if (options.dash) ctx.setLineDash(options.dash);
  tracePath(ctx, points, toScreen);
  ctx.stroke();
  ctx.restore();
}

function drawGrid(ctx: Ctx, model: GroundModel): void {
  const { camera, bounds } = model;
  const step = niceGridStep(camera.scale);
  const x0 = Math.floor(bounds.minX / step) * step;
  const x1 = Math.ceil(bounds.maxX / step) * step;
  const y0 = Math.floor(bounds.minY / step) * step;
  const y1 = Math.ceil(bounds.maxY / step) * step;

  ctx.save();
  ctx.font = '10px ui-sans-serif, system-ui, sans-serif';
  ctx.lineWidth = 1;
  for (let x = x0; x <= x1 + 1e-9; x += step) {
    const s = camera.toScreen({ x, y: 0 });
    const major = Math.abs(x / (step * 2) - Math.round(x / (step * 2))) < 1e-6;
    ctx.strokeStyle = Math.abs(x) < 1e-9 ? GROUND_COLORS.axis : major ? GROUND_COLORS.gridMajor : GROUND_COLORS.gridMinor;
    ctx.beginPath();
    ctx.moveTo(s.x, 0);
    ctx.lineTo(s.x, camera.height);
    ctx.stroke();
    if (Math.abs(x) > 1e-9) {
      ctx.fillStyle = GROUND_COLORS.gridLabel;
      ctx.fillText(`${Number(x.toFixed(2))}`, s.x + 3, camera.height - 6);
    }
  }
  for (let y = y0; y <= y1 + 1e-9; y += step) {
    const s = camera.toScreen({ x: 0, y });
    const major = Math.abs(y / (step * 2) - Math.round(y / (step * 2))) < 1e-6;
    ctx.strokeStyle = Math.abs(y) < 1e-9 ? GROUND_COLORS.axis : major ? GROUND_COLORS.gridMajor : GROUND_COLORS.gridMinor;
    ctx.beginPath();
    ctx.moveTo(0, s.y);
    ctx.lineTo(camera.width, s.y);
    ctx.stroke();
    if (Math.abs(y) > 1e-9) {
      ctx.fillStyle = GROUND_COLORS.gridLabel;
      ctx.fillText(`${Number(y.toFixed(2))}`, 6, s.y - 3);
    }
  }
  // 坐标轴方向标注
  ctx.fillStyle = GROUND_COLORS.textDim;
  ctx.font = '11px ui-sans-serif, system-ui, sans-serif';
  const ox = camera.toScreen({ x: 0, y: 0 });
  ctx.fillText('x →', camera.width - 44, ox.y - 8);
  ctx.fillText('y ↓（地面）', ox.x + 8, 14);
  ctx.restore();
}

function drawTrajectories(ctx: Ctx, model: GroundModel, layers: GroundLayerVisibility): void {
  const { frames, camera } = model;
  const to = camera.toScreen;
  const pick = (key: 'source' | 'target' | 'plain' | 'locked', part: 'root' | FootId): Vec2[] =>
    frames.map((f: Frame) => (part === 'root' ? f[key].root : f[key].feet[part]));

  if (layers.source) {
    strokeTrack(ctx, pick('source', 'root'), to, GROUND_COLORS.sourceRoot, 3, { alpha: 0.85 });
    strokeTrack(ctx, pick('source', 'L'), to, GROUND_COLORS.sourceFootL, 1.8, { alpha: 0.8 });
    strokeTrack(ctx, pick('source', 'R'), to, GROUND_COLORS.sourceFootR, 1.8, { alpha: 0.8, dash: [4, 5] });
  }
  if (layers.target) {
    strokeTrack(ctx, pick('target', 'root'), to, GROUND_COLORS.targetRoot, 3, { alpha: 0.9 });
    strokeTrack(ctx, pick('target', 'L'), to, GROUND_COLORS.targetFootL, 1.8, { alpha: 0.85 });
    strokeTrack(ctx, pick('target', 'R'), to, GROUND_COLORS.targetFootR, 1.8, { alpha: 0.85, dash: [4, 5] });
  }
  if (layers.plain) {
    strokeTrack(ctx, pick('plain', 'root'), to, GROUND_COLORS.plainRoot, 3.2, { alpha: 0.95 });
    strokeTrack(ctx, pick('plain', 'L'), to, GROUND_COLORS.plainFootL, 2, { alpha: 0.95 });
    strokeTrack(ctx, pick('plain', 'R'), to, GROUND_COLORS.plainFootR, 2, { alpha: 0.95, dash: [5, 4] });
  }
  if (layers.locked) {
    strokeTrack(ctx, pick('locked', 'root'), to, GROUND_COLORS.lockedRoot, 3.2, { alpha: 0.95 });
    strokeTrack(ctx, pick('locked', 'L'), to, GROUND_COLORS.lockedFootL, 2, { alpha: 0.95 });
    strokeTrack(ctx, pick('locked', 'R'), to, GROUND_COLORS.lockedFootR, 2, { alpha: 0.95, dash: [5, 4] });
  }
}

function drawDiamond(ctx: Ctx, s: Vec2, r: number, fill: string, stroke: string): void {
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(s.x, s.y - r);
  ctx.lineTo(s.x + r, s.y);
  ctx.lineTo(s.x, s.y + r);
  ctx.lineTo(s.x - r, s.y);
  ctx.closePath();
  ctx.fillStyle = fill;
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle = stroke;
  ctx.stroke();
  ctx.restore();
}

function drawSquare(ctx: Ctx, s: Vec2, r: number, fill: string, stroke: string): void {
  ctx.save();
  ctx.beginPath();
  ctx.rect(s.x - r, s.y - r, r * 2, r * 2);
  ctx.fillStyle = fill;
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle = stroke;
  ctx.stroke();
  ctx.restore();
}

function drawLabel(ctx: Ctx, text: string, s: Vec2, color: string, dx = 10, dy = -10): void {
  ctx.save();
  ctx.font = '600 12px ui-sans-serif, system-ui, sans-serif';
  ctx.lineWidth = 3;
  ctx.strokeStyle = 'rgba(8,16,24,0.9)';
  ctx.strokeText(text, s.x + dx, s.y + dy);
  ctx.fillStyle = color;
  ctx.fillText(text, s.x + dx, s.y + dy);
  ctx.restore();
}

function drawPinMarkers(ctx: Ctx, model: GroundModel): void {
  const { camera, pins, t } = model;
  for (const pin of pins) {
    const s = camera.toScreen(pin.point);
    if (pin.kind === 'source-anchor') {
      drawDiamond(ctx, s, 9, GROUND_COLORS.anchor, '#3a2f08');
      drawLabel(ctx, `切换前锚点 ${pin.foot}（固定）`, s, GROUND_COLORS.anchor, 12, -12);
    } else {
      drawSquare(ctx, s, 8, GROUND_COLORS.landing, '#2c1a3d');
      drawLabel(ctx, `目标落点 ${pin.foot}`, s, GROUND_COLORS.landing, 12, 20);
    }
    // 时间窗在当前时刻是否生效：外圈高亮
    const active = t >= pin.windowStart - 1e-7 && t <= pin.windowEnd + 1e-7;
    if (active) {
      ctx.save();
      ctx.strokeStyle = pin.kind === 'source-anchor' ? GROUND_COLORS.anchor : GROUND_COLORS.landing;
      ctx.globalAlpha = 0.55;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(s.x, s.y, 15, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }
  }
}

function drawConflictGeometry(ctx: Ctx, model: GroundModel): void {
  const conflict = model.frame.conflict;
  if (!conflict) return;
  const { camera, frame } = model;

  // 未满足的约束误差线（锁定结果脚位置 -> 约束点）
  for (const err of conflict.errors) {
    if (err.residual < 0.02) continue;
    const a = camera.toScreen(err.actual);
    const b = camera.toScreen(err.pin);
    ctx.save();
    ctx.strokeStyle = GROUND_COLORS.conflict;
    ctx.globalAlpha = 0.8;
    ctx.lineWidth = 1.6;
    ctx.setLineDash([3, 4]);
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
    ctx.restore();
  }

  // 两个反推根位置之间的冲突间距
  const roots = Object.values(conflict.impliedRoots).filter((p): p is Vec2 => Boolean(p));
  if (roots.length >= 2) {
    const a = camera.toScreen(roots[0]);
    const b = camera.toScreen(roots[1]);
    ctx.save();
    ctx.strokeStyle = GROUND_COLORS.conflict;
    ctx.lineWidth = 2.2;
    ctx.setLineDash([7, 5]);
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
    ctx.setLineDash([]);
    for (const p of roots) {
      const s = camera.toScreen(p);
      ctx.strokeStyle = GROUND_COLORS.conflict;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(s.x - 5, s.y - 5);
      ctx.lineTo(s.x + 5, s.y + 5);
      ctx.moveTo(s.x + 5, s.y - 5);
      ctx.lineTo(s.x - 5, s.y + 5);
      ctx.stroke();
    }
    const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    drawLabel(
      ctx,
      `双脚约束冲突 Δ根=${conflict.gap.toFixed(2)}m @t=${model.t.toFixed(2)}s`,
      mid,
      GROUND_COLORS.conflict,
      8,
      -8,
    );
    ctx.restore();
  }
  void frame;
}

/** 画根节点朝向箭头 + 脚标记。 */
function drawRootArrow(
  ctx: Ctx,
  camera: GroundModel['camera'],
  root: Vec2,
  heading: number,
  color: string,
  radius: number,
  filled: boolean,
): Vec2 {
  const s = camera.toScreen(root);
  const dir = { x: Math.cos(heading), y: Math.sin(heading) };
  const shaftLen = 22;
  const tip = { x: s.x + dir.x * shaftLen, y: s.y + dir.y * shaftLen };
  ctx.save();
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = 2.4;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(s.x, s.y);
  ctx.lineTo(tip.x, tip.y);
  ctx.stroke();
  // 箭头头部
  const headLen = 9;
  const base = { x: tip.x - dir.x * headLen, y: tip.y - dir.y * headLen };
  const perp = { x: -dir.y, y: dir.x };
  ctx.beginPath();
  ctx.moveTo(tip.x, tip.y);
  ctx.lineTo(base.x + perp.x * 4.5, base.y + perp.y * 4.5);
  ctx.lineTo(base.x - perp.x * 4.5, base.y - perp.y * 4.5);
  ctx.closePath();
  ctx.fill();
  // 根节点圆点
  ctx.beginPath();
  ctx.arc(s.x, s.y, radius, 0, Math.PI * 2);
  if (filled) {
    ctx.fillStyle = color;
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = 'rgba(6,14,22,0.9)';
    ctx.stroke();
  } else {
    ctx.lineWidth = 2.2;
    ctx.strokeStyle = color;
    ctx.stroke();
  }
  ctx.restore();
  return s;
}

function drawFootDot(ctx: Ctx, camera: GroundModel['camera'], foot: Vec2, color: string, filled: boolean, label?: FootId): void {
  const s = camera.toScreen(foot);
  ctx.save();
  ctx.beginPath();
  ctx.arc(s.x, s.y, 6, 0, Math.PI * 2);
  if (filled) {
    ctx.fillStyle = color;
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = 'rgba(6,14,22,0.9)';
    ctx.stroke();
  } else {
    ctx.lineWidth = 2;
    ctx.strokeStyle = color;
    ctx.stroke();
  }
  if (label) {
    ctx.font = '700 10px ui-sans-serif, system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineWidth = 3;
    ctx.strokeStyle = 'rgba(6,14,22,0.95)';
    ctx.strokeText(label, s.x, s.y + 0.5);
    ctx.fillStyle = '#08131d';
    ctx.fillText(label, s.x, s.y + 0.5);
  }
  ctx.restore();
}

function drawCurrentMarkers(ctx: Ctx, model: GroundModel, layers: GroundLayerVisibility): void {
  const { camera, frame } = model;

  // 原始片段当前点（小实心点，不画标签，避免与结果标记重叠）
  if (layers.source) {
    for (const f of [frame.source]) {
      drawRootArrow(ctx, camera, f.root, f.heading, GROUND_COLORS.sourceRoot, 4, true);
      drawFootDot(ctx, camera, f.feet.L, GROUND_COLORS.sourceFootL, true);
      drawFootDot(ctx, camera, f.feet.R, GROUND_COLORS.sourceFootR, true);
    }
  }
  if (layers.target) {
    drawRootArrow(ctx, camera, frame.target.root, frame.target.heading, GROUND_COLORS.targetRoot, 4, true);
    drawFootDot(ctx, camera, frame.target.feet.L, GROUND_COLORS.targetFootL, true);
    drawFootDot(ctx, camera, frame.target.feet.R, GROUND_COLORS.targetFootR, true);
  }

  // 普通混合：空心标记
  if (layers.plain) {
    drawRootArrow(ctx, camera, frame.plain.root, frame.plain.heading, GROUND_COLORS.plainRoot, 6, false);
    drawFootDot(ctx, camera, frame.plain.feet.L, GROUND_COLORS.plainFootL, false);
    drawFootDot(ctx, camera, frame.plain.feet.R, GROUND_COLORS.plainFootR, false);
  }

  // 保留支撑脚：实心标记 + L/R 标签
  if (layers.locked) {
    drawRootArrow(ctx, camera, frame.locked.root, frame.locked.heading, GROUND_COLORS.lockedRoot, 6, true);
    drawFootDot(ctx, camera, frame.locked.feet.L, GROUND_COLORS.lockedFootL, true, 'L');
    drawFootDot(ctx, camera, frame.locked.feet.R, GROUND_COLORS.lockedFootR, true, 'R');
  }
}

/** 绘制整幅地面轨迹图。 */
export function drawGround(ctx: Ctx, model: GroundModel, layers: GroundLayerVisibility = DEFAULT_GROUND_LAYERS): void {
  const { width, height } = model.camera;
  ctx.save();
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = GROUND_COLORS.background;
  ctx.fillRect(0, 0, width, height);
  drawGrid(ctx, model);
  drawTrajectories(ctx, model, layers);
  if (layers.diagnostics) {
    drawPinMarkers(ctx, model);
    drawConflictGeometry(ctx, model);
  }
  drawCurrentMarkers(ctx, model, layers);
  ctx.restore();
}

/** 供测试/UI 使用：录制式上下文也可调用的安全入口（类型由调用方断言）。 */
export function drawGroundOnContext(ctx: CanvasRenderingContext2D, model: GroundModel, layers?: GroundLayerVisibility): void {
  drawGround(ctx, model, layers);
}
