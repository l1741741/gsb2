/**
 * 浏览器 Canvas 2D 场景渲染：与校验/回放共用同一份报告输入，
 * 按当前帧绘制台面、挡板时序状态、路线、可达足迹与被挡路段。
 */

import { FIXED_SCALE } from '../types.js';
import type { BlockedGroup, ValidationReport } from '../types.js';

export interface RenderOptions {
  frameIndex: number;
  showPath: boolean;
  showReachable: boolean;
  showBlocked: boolean;
  showGrid: boolean;
  selectedSegmentKey: string | null;
}

interface View {
  scale: number;
  ox: number;
  oy: number;
  dpr: number;
  cssW: number;
  cssH: number;
}

const COLORS = {
  bg: '#0e1320',
  grid: 'rgba(148,163,184,0.10)',
  bounds: 'rgba(203,213,225,0.55)',
  staticPlatform: '#334155',
  staticStroke: '#64748b',
  movingPlatform: '#1d4ed8',
  movingStroke: '#93c5fd',
  rangeLine: 'rgba(147,197,253,0.55)',
  barrierActive: 'rgba(220,38,38,0.62)',
  barrierActiveStroke: '#f87171',
  barrierOpenFill: 'rgba(34,197,94,0.10)',
  barrierOpenStroke: '#4ade80',
  entrance: '#34d399',
  exit: '#fbbf24',
  char: '#fde68a',
  charStroke: '#92400e',
  path: 'rgba(34,211,238,0.9)',
  reachable: 'rgba(129,140,248,0.30)',
  blocked: '#fb923c',
  blockedSelected: '#fef08a',
  text: '#e2e8f0',
  textDim: '#94a3b8',
};

function computeView(canvas: HTMLCanvasElement, report: ValidationReport): View {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const cssW = canvas.clientWidth || 900;
  const cssH = canvas.clientHeight || 520;
  if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
  }
  const W = report.input.bounds.w / FIXED_SCALE;
  const H = report.input.bounds.h / FIXED_SCALE;
  const pad = 28;
  const scale = Math.min((cssW - pad * 2) / W, (cssH - pad * 2) / H);
  return {
    scale,
    ox: (cssW - W * scale) / 2,
    oy: (cssH - H * scale) / 2,
    dpr,
    cssW,
    cssH,
  };
}

function worldToScreen(v: View, x: number, y: number): [number, number] {
  return [v.ox + x * v.scale, v.oy + y * v.scale];
}

function rectScreen(v: View, r: { x: number; y: number; w: number; h: number }) {
  const [x, y] = worldToScreen(v, r.x, r.y);
  return { x, y, w: r.w * v.scale, h: r.h * v.scale };
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

export function renderScene(canvas: HTMLCanvasElement, report: ValidationReport, opts: RenderOptions): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const v = computeView(canvas, report);
  const { dpr } = v;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = COLORS.bg;
  ctx.fillRect(0, 0, v.cssW, v.cssH);

  const W = report.input.bounds.w / FIXED_SCALE;
  const H = report.input.bounds.h / FIXED_SCALE;
  const frame = report.frames[Math.min(opts.frameIndex, report.frames.length - 1)];
  const tick = frame?.tick ?? 0;

  // 网格
  if (opts.showGrid) {
    ctx.strokeStyle = COLORS.grid;
    ctx.lineWidth = 1;
    ctx.font = '10px ui-monospace, monospace';
    ctx.fillStyle = COLORS.textDim;
    for (let x = 0; x <= W; x += 100) {
      const [sx] = worldToScreen(v, x, 0);
      ctx.beginPath();
      ctx.moveTo(sx, v.oy);
      ctx.lineTo(sx, v.oy + H * v.scale);
      ctx.stroke();
      if (x % 200 === 0 && x > 0) ctx.fillText(String(x), sx + 2, v.oy + H * v.scale + 14);
    }
    for (let y = 0; y <= H; y += 100) {
      const [, sy] = worldToScreen(v, 0, y);
      ctx.beginPath();
      ctx.moveTo(v.ox, sy);
      ctx.lineTo(v.ox + W * v.scale, sy);
      ctx.stroke();
      if (y % 200 === 0 && y > 0) ctx.fillText(String(y), v.ox - 26, sy + 3);
    }
  }

  // bounds 边框
  const b = rectScreen(v, { x: 0, y: 0, w: report.input.bounds.w, h: report.input.bounds.h });
  ctx.strokeStyle = COLORS.bounds;
  ctx.lineWidth = 1.5;
  ctx.strokeRect(b.x, b.y, b.w, b.h);

  // 运动台面的行程范围
  for (const p of report.input.platforms) {
    if (!p.motion) continue;
    const [a, bRange] = p.motion.range;
    const axis = p.motion.axis;
    ctx.strokeStyle = COLORS.rangeLine;
    ctx.setLineDash([5, 5]);
    ctx.lineWidth = 1.5;
    if (axis === 'y') {
      const cx = p.rects[tick]!.x / FIXED_SCALE + (p.rects[tick]!.w / FIXED_SCALE) / 2;
      const [sx] = worldToScreen(v, cx, 0);
      const [, yA] = worldToScreen(v, 0, a);
      const [, yB] = worldToScreen(v, 0, bRange);
      ctx.beginPath();
      ctx.moveTo(sx, yA);
      ctx.lineTo(sx, yB);
      ctx.stroke();
      for (const yy of [yA, yB]) {
        ctx.beginPath();
        ctx.moveTo(sx - 5, yy);
        ctx.lineTo(sx + 5, yy);
        ctx.stroke();
      }
    } else {
      const cy = p.rects[tick]!.y / FIXED_SCALE + (p.rects[tick]!.h / FIXED_SCALE) / 2;
      const [, sy] = worldToScreen(v, 0, cy);
      const [xA] = worldToScreen(v, a, 0);
      const [xB] = worldToScreen(v, bRange, 0);
      ctx.beginPath();
      ctx.moveTo(xA, sy);
      ctx.lineTo(xB, sy);
      ctx.stroke();
      for (const xx of [xA, xB]) {
        ctx.beginPath();
        ctx.moveTo(xx, sy - 5);
        ctx.lineTo(xx, sy + 5);
        ctx.stroke();
      }
    }
    ctx.setLineDash([]);
  }

  // 可达足迹
  if (opts.showReachable && report.diagnostics.reachableSample.length > 0) {
    ctx.fillStyle = COLORS.reachable;
    for (const p of report.diagnostics.reachableSample) {
      const [sx, sy] = worldToScreen(v, p.cx, p.feetY - 17);
      ctx.beginPath();
      ctx.arc(sx, sy, 1.6, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // 出口
  drawExit(ctx, v, report);
  // 入口
  drawEntrance(ctx, v, report);

  // 台面
  for (const p of report.input.platforms) {
    const r = p.rects[tick]!;
    const sr = rectScreen(v, r);
    const moving = p.motion !== null;
    ctx.fillStyle = moving ? COLORS.movingPlatform : COLORS.staticPlatform;
    ctx.strokeStyle = moving ? COLORS.movingStroke : COLORS.staticStroke;
    ctx.lineWidth = 1.5;
    roundRect(ctx, sr.x, sr.y, sr.w, sr.h, 4);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = moving ? '#dbeafe' : COLORS.textDim;
    ctx.font = '11px system-ui, sans-serif';
    ctx.fillText(p.label, sr.x + 6, sr.y - 6);
  }

  // 挡板
  for (const bd of report.input.barriers) {
    const active = bd.activeAt[tick] === true;
    const sr = rectScreen(v, bd.rect);
    if (active) {
      ctx.fillStyle = COLORS.barrierActive;
      ctx.fillRect(sr.x, sr.y, sr.w, sr.h);
      // 斜纹
      ctx.save();
      ctx.beginPath();
      ctx.rect(sr.x, sr.y, sr.w, sr.h);
      ctx.clip();
      ctx.strokeStyle = 'rgba(254,202,202,0.55)';
      ctx.lineWidth = 2;
      for (let d = -sr.h; d < sr.w + sr.h; d += 10) {
        ctx.beginPath();
        ctx.moveTo(sr.x + d, sr.y + sr.h);
        ctx.lineTo(sr.x + d + sr.h, sr.y);
        ctx.stroke();
      }
      ctx.restore();
      ctx.strokeStyle = COLORS.barrierActiveStroke;
      ctx.lineWidth = 2;
      ctx.strokeRect(sr.x, sr.y, sr.w, sr.h);
    } else {
      ctx.fillStyle = COLORS.barrierOpenFill;
      ctx.fillRect(sr.x, sr.y, sr.w, sr.h);
      ctx.strokeStyle = COLORS.barrierOpenStroke;
      ctx.lineWidth = 1.8;
      ctx.setLineDash([7, 5]);
      ctx.strokeRect(sr.x, sr.y, sr.w, sr.h);
      ctx.setLineDash([]);
    }
    ctx.fillStyle = active ? '#fecaca' : '#bbf7d0';
    ctx.font = 'bold 11px system-ui, sans-serif';
    ctx.fillText(`${bd.label} ${active ? '伸出/启用' : '收回/通行'}`, sr.x, sr.y - 7);
  }

  // 被挡路段
  if (opts.showBlocked) {
    const centerOffset = report.input.character.h / FIXED_SCALE / 2;
    for (const g of report.diagnostics.blockedGroups) drawBlockedGroup(ctx, v, g, opts.selectedSegmentKey, centerOffset);
  }

  // 路线轨迹
  if (opts.showPath && report.frames.length > 1) {
    const hPx = report.input.character.h / FIXED_SCALE;
    ctx.strokeStyle = COLORS.path;
    ctx.lineWidth = 2.5;
    ctx.lineJoin = 'round';
    ctx.beginPath();
    report.frames.forEach((f, i) => {
      const [sx, sy] = worldToScreen(v, f.cx, f.y + hPx / 2);
      if (i === 0) ctx.moveTo(sx, sy);
      else ctx.lineTo(sx, sy);
    });
    ctx.stroke();
    // 已播放部分高亮
    if (frame && opts.frameIndex > 0) {
      ctx.strokeStyle = '#a5f3fc';
      ctx.lineWidth = 3;
      ctx.beginPath();
      for (let i = 0; i <= opts.frameIndex && i < report.frames.length; i++) {
        const f = report.frames[i]!;
        const [sx, sy] = worldToScreen(v, f.cx, f.y + hPx / 2);
        if (i === 0) ctx.moveTo(sx, sy);
        else ctx.lineTo(sx, sy);
      }
      ctx.stroke();
    }
  }

  // 当前帧角色
  if (frame) {
    const wPx = report.input.character.w / FIXED_SCALE;
    const hPx = report.input.character.h / FIXED_SCALE;
    const [sx, sy] = worldToScreen(v, frame.x, frame.y);
    const sw = wPx * v.scale;
    const sh = hPx * v.scale;
    ctx.fillStyle = COLORS.char;
    ctx.strokeStyle = COLORS.charStroke;
    ctx.lineWidth = 2;
    roundRect(ctx, sx, sy, sw, sh, 5);
    ctx.fill();
    ctx.stroke();
    // 朝向
    const dir = frame.action?.dir ?? 1;
    ctx.fillStyle = COLORS.charStroke;
    const eyeX = dir < 0 ? sx + sw * 0.25 : sx + sw * 0.72;
    ctx.beginPath();
    ctx.arc(eyeX, sy + sh * 0.38, Math.max(1.6, sw * 0.09), 0, Math.PI * 2);
    ctx.fill();
    // 跳跃标记
    if (frame.action?.jump === 1) {
      ctx.fillStyle = '#7dd3fc';
      ctx.font = 'bold 13px system-ui';
      ctx.fillText('↑', sx + sw / 2 - 4, sy - 6);
    }
  }

  // 角标：当前 tick / 时间
  ctx.fillStyle = 'rgba(2,6,23,0.72)';
  const label = `tick ${tick}  t=${(tick * report.input.dt).toFixed(2)}s / ${report.input.timeLimit}s`;
  ctx.font = '12px ui-monospace, monospace';
  const tw = ctx.measureText(label).width;
  roundRect(ctx, v.cssW - tw - 22, 10, tw + 16, 24, 6);
  ctx.fill();
  ctx.fillStyle = COLORS.text;
  ctx.fillText(label, v.cssW - tw - 14, 26);
}

function drawExit(ctx: CanvasRenderingContext2D, v: View, report: ValidationReport): void {
  const e = report.input.exit;
  const sr = rectScreen(v, e);
  ctx.fillStyle = 'rgba(251,191,36,0.16)';
  ctx.strokeStyle = COLORS.exit;
  ctx.lineWidth = 2;
  ctx.setLineDash([6, 4]);
  roundRect(ctx, sr.x, sr.y, sr.w, sr.h, 6);
  ctx.fill();
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.fillStyle = COLORS.exit;
  ctx.font = 'bold 12px system-ui, sans-serif';
  ctx.fillText('出口 EXIT', sr.x + 4, sr.y - 7);
}

function drawEntrance(ctx: CanvasRenderingContext2D, v: View, report: ValidationReport): void {
  const e = report.input.entrance;
  const [sx, sy] = worldToScreen(v, e.x / FIXED_SCALE, e.y / FIXED_SCALE);
  ctx.fillStyle = COLORS.entrance;
  ctx.beginPath();
  ctx.moveTo(sx, sy - 26);
  ctx.lineTo(sx + 16, sy - 18);
  ctx.lineTo(sx, sy - 10);
  ctx.closePath();
  ctx.fill();
  ctx.fillRect(sx - 1.5, sy - 26, 3, 26);
  ctx.fillStyle = COLORS.entrance;
  ctx.font = 'bold 12px system-ui, sans-serif';
  ctx.fillText('入口', sx - 14, sy + 16);
}

function drawBlockedGroup(
  ctx: CanvasRenderingContext2D,
  v: View,
  g: BlockedGroup,
  selectedKey: string | null,
  centerOffsetPx: number,
): void {
  g.segments.forEach((seg, i) => {
    const key = `${g.barrierId}:${seg.tick}:${i}`;
    const selected = selectedKey === key || selectedKey === `${g.barrierId}:${seg.tick}`;
    const [x0, y0] = worldToScreen(v, seg.from.x, seg.from.y + centerOffsetPx);
    const [x1, y1] = worldToScreen(v, seg.to.x, seg.to.y + centerOffsetPx);
    ctx.strokeStyle = selected ? COLORS.blockedSelected : COLORS.blocked;
    ctx.lineWidth = selected ? 4 : 2;
    ctx.globalAlpha = selected ? 1 : 0.75;
    ctx.beginPath();
    ctx.moveTo(x0, y0);
    ctx.lineTo(x1, y1);
    ctx.stroke();
    // 箭头
    const ang = Math.atan2(y1 - y0, x1 - x0);
    const ah = 7;
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x1 - ah * Math.cos(ang - 0.4), y1 - ah * Math.sin(ang - 0.4));
    ctx.lineTo(x1 - ah * Math.cos(ang + 0.4), y1 - ah * Math.sin(ang + 0.4));
    ctx.closePath();
    ctx.fillStyle = ctx.strokeStyle;
    ctx.fill();
    ctx.globalAlpha = 1;
  });
}
