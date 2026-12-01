// 零依赖 Canvas 2D 三维预览器：
// - 场外轨道相机：拖拽旋转、滚轮缩放、右键/中键平移、双击复位、双指捏合；
// - 透视投影 + 深度淡化 + 线段近裁剪；
// - 绘制轨道（按方案着色）、不可靠区段红色高亮、控制点、停顿标记、关注点、
//   当前凝视连线、相机机身与视锥；
// - 支持 external（场外）/ pov（机位视角）/ split（场外 + 机位画中画）三种模式。

import { V, clamp } from '../core/vec3.js';

function hexRgba(hex, alpha) {
  const h = hex.replace('#', '');
  const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
  const n = parseInt(full, 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return `rgba(${r},${g},${b},${alpha})`;
}

function roundRectPath(ctx, x, y, w, h, r) {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

export function makeProjector(rect, eye, basis, fovDeg) {
  const focal = (rect.h / 2) / Math.tan((fovDeg * Math.PI) / 360);
  const cx = rect.x + rect.w / 2;
  const cy = rect.y + rect.h / 2;
  return {
    rect,
    focal,
    eye,
    basis,
    cam(p) {
      const q = V.sub(p, eye);
      return { x: V.dot(q, basis.r), y: V.dot(q, basis.u), z: V.dot(q, basis.f) };
    },
    screen(c) {
      const s = focal / c.z;
      return { x: cx + c.x * s, y: cy - c.y * s, scale: s, z: c.z };
    },
    project(p) {
      const c = this.cam(p);
      if (c.z <= 0.08) return null;
      return this.screen(c);
    },
    // 3D 线段近平面裁剪后返回屏幕端点。
    segment(a, b, near = 0.1) {
      let ca = this.cam(a);
      let cb = this.cam(b);
      if (ca.z < near && cb.z < near) return null;
      if (ca.z < near) {
        const t = (near - ca.z) / (cb.z - ca.z);
        ca = { x: ca.x + (cb.x - ca.x) * t, y: ca.y + (cb.y - ca.y) * t, z: near };
      }
      if (cb.z < near) {
        const t = (near - cb.z) / (ca.z - cb.z);
        cb = { x: cb.x + (ca.x - cb.x) * t, y: cb.y + (ca.y - cb.y) * t, z: near };
      }
      return [this.screen(ca), this.screen(cb)];
    },
  };
}

export function orbitBasis(orbit) {
  const cp = Math.cos(orbit.pitch);
  const sp = Math.sin(orbit.pitch);
  const offset = [
    orbit.dist * cp * Math.sin(orbit.yaw),
    orbit.dist * sp,
    orbit.dist * cp * Math.cos(orbit.yaw),
  ];
  const eye = V.add(orbit.target, offset);
  const f = V.norm(V.scale(offset, -1));
  const frame = frameFromForwardSafe(f, [0, 1, 0]);
  return { eye, basis: { f, r: frame.r, u: frame.u } };
}

function frameFromForwardSafe(f, upHint) {
  let r = V.cross(f, upHint);
  if (V.len(r) < 1e-8) {
    r = V.cross(f, [0, 0, 1]);
    if (V.len(r) < 1e-8) r = V.cross(f, [1, 0, 0]);
  }
  r = V.norm(r);
  const u = V.cross(r, f);
  return { r, u: V.norm(u) };
}

export class PreviewView {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.mode = 'external';
    this.orbit = { yaw: -0.85, pitch: 0.42, dist: 36, target: [0, 2, 0], fov: 42 };
    this._pointers = new Map();
    this._pinchDist = 0;
    this._attach();
    this.resize();
  }

  setMode(mode) {
    this.mode = mode;
  }

  resize() {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.max(1, this.canvas.clientWidth);
    const h = Math.max(1, this.canvas.clientHeight);
    const bw = Math.round(w * dpr);
    const bh = Math.round(h * dpr);
    if (this.canvas.width !== bw || this.canvas.height !== bh) {
      this.canvas.width = bw;
      this.canvas.height = bh;
    }
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.cssW = w;
    this.cssH = h;
  }

  fitTo(points, targetY) {
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    for (const p of points) {
      for (let k = 0; k < 3; k++) {
        min[k] = Math.min(min[k], p[k]);
        max[k] = Math.max(max[k], p[k]);
      }
    }
    const cx = (min[0] + max[0]) / 2;
    const cz = (min[2] + max[2]) / 2;
    let radius = 1;
    for (const p of points) radius = Math.max(radius, Math.hypot(p[0] - cx, p[2] - cz));
    const ty = targetY ?? (min[1] + max[1]) / 2;
    this.orbit.target = [cx, ty, cz];
    this.orbit.dist = clamp(radius * 2.7 + 7, 10, 220);
    this.orbit.yaw = -0.85;
    this.orbit.pitch = 0.4;
  }

  resetView(points, targetY) {
    this.fitTo(points, targetY);
  }

  _attach() {
    const canvas = this.canvas;
    canvas.addEventListener('pointerdown', (e) => {
      canvas.setPointerCapture?.(e.pointerId);
      this._pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (this._pointers.size === 2) {
        const [a, b] = [...this._pointers.values()];
        this._pinchDist = Math.hypot(a.x - b.x, a.y - b.y);
      }
      canvas.style.cursor = 'grabbing';
    });
    canvas.addEventListener('pointermove', (e) => {
      if (!this._pointers.has(e.pointerId)) return;
      const prev = this._pointers.get(e.pointerId);
      const dx = e.clientX - prev.x;
      const dy = e.clientY - prev.y;
      this._pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

      if (this._pointers.size === 2) {
        const [a, b] = [...this._pointers.values()];
        const d = Math.hypot(a.x - b.x, a.y - b.y);
        if (this._pinchDist > 0) {
          this.orbit.dist = clamp(this.orbit.dist * (this._pinchDist / d), 2, 500);
        }
        this._pinchDist = d;
        return;
      }
      if (this.mode === 'pov') return;
      const pan = e.button === 2 || e.shiftKey || (e.buttons & 2) !== 0;
      if (pan) {
        const { basis } = orbitBasis(this.orbit);
        const k = this.orbit.dist * 0.0016;
        this.orbit.target = V.add(this.orbit.target, V.scale(basis.r, -dx * k));
        this.orbit.target = V.add(this.orbit.target, V.scale(basis.u, dy * k));
      } else {
        this.orbit.yaw -= dx * 0.0052;
        // 与主流轨道控制器一致：向下拖（dy>0）抬升机位、俯视；向上拖则降低。
        this.orbit.pitch = clamp(this.orbit.pitch + dy * 0.0052, -1.45, 1.45);
      }
    });
    const end = (e) => {
      this._pointers.delete(e.pointerId);
      if (this._pointers.size < 2) this._pinchDist = 0;
      canvas.style.cursor = this.mode === 'pov' ? 'default' : 'grab';
    };
    canvas.addEventListener('pointerup', end);
    canvas.addEventListener('pointercancel', end);
    canvas.addEventListener('contextmenu', (e) => e.preventDefault());
    canvas.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        this.orbit.dist = clamp(this.orbit.dist * Math.exp(e.deltaY * 0.0011), 2, 500);
      },
      { passive: false },
    );
    canvas.addEventListener('dblclick', () => this.onReset?.());
    canvas.style.cursor = 'grab';
  }

  render(frame) {
    this.resize();
    const ctx = this.ctx;
    const W = this.cssW;
    const H = this.cssH;
    ctx.clearRect(0, 0, W, H);
    paintBackground(ctx, W, H);

    if (frame.mode === 'pov') {
      const active = frame.povPaints?.[0];
      if (active) {
        const rect = { x: 0, y: 0, w: W, h: H };
        const proj = makePovProjector(rect, active.pose);
        paintWorld(ctx, proj, frame, frame.povPaints, { labels: true, reticle: true });
        drawPovHud(ctx, rect, active);
      }
    } else if (frame.mode === 'split') {
      const rect = { x: 0, y: 0, w: W, h: H };
      const { eye, basis } = orbitBasis(this.orbit);
      const proj = makeProjector(rect, eye, basis, this.orbit.fov);
      paintWorld(ctx, proj, frame, frame.externalPaints, { labels: true });
      // 机位画中画。
      const iw = Math.min(360, W * 0.42);
      const ih = iw * 9 / 16;
      const inset = { x: W - iw - 14, y: H - ih - 14, w: iw, h: ih };
      ctx.save();
      roundRectPath(ctx, inset.x - 1, inset.y - 1, inset.w + 2, inset.h + 2, 10);
      ctx.fillStyle = '#0a1520';
      ctx.fill();
      ctx.strokeStyle = '#3a5872';
      ctx.lineWidth = 1.5;
      ctx.stroke();
      ctx.clip();
      const active = frame.povPaints?.[0];
      if (active) {
        const ip = makePovProjector(inset, active.pose);
        paintWorld(ctx, ip, frame, [active], { labels: false, reticle: true, inset: true });
        ctx.fillStyle = 'rgba(8,18,28,0.72)';
        ctx.fillRect(inset.x, inset.y, inset.w, 22);
        ctx.fillStyle = '#cfe6f5';
        ctx.font = '11px ui-sans-serif, system-ui, sans-serif';
        ctx.textBaseline = 'middle';
        ctx.fillText(`机位视角 · ${active.model.plan.name}`, inset.x + 10, inset.y + 11);
      }
      ctx.restore();
    } else {
      const rect = { x: 0, y: 0, w: W, h: H };
      const { eye, basis } = orbitBasis(this.orbit);
      const proj = makeProjector(rect, eye, basis, this.orbit.fov);
      paintWorld(ctx, proj, frame, frame.externalPaints, { labels: true });
    }
  }
}

function makePovProjector(rect, pose) {
  const o = pose.orientation;
  // 导出姿态用 forward/right/up 命名，投影器内部基约定为 f/r/u。
  const basis = { f: o.forward, r: o.right, u: o.up };
  return makeProjector(rect, pose.position, basis, pose.camera.fovDeg);
}

function paintBackground(ctx, W, H) {
  const g = ctx.createLinearGradient(0, 0, 0, H);
  g.addColorStop(0, '#0c1a28');
  g.addColorStop(0.55, '#102436');
  g.addColorStop(1, '#0a1622');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W, H);
  const rg = ctx.createRadialGradient(W * 0.5, H * 0.42, 10, W * 0.5, H * 0.42, Math.max(W, H) * 0.75);
  rg.addColorStop(0, 'rgba(77,208,225,0.07)');
  rg.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = rg;
  ctx.fillRect(0, 0, W, H);
}

function paintWorld(ctx, proj, frame, paints, opts) {
  const groundY = frame.groundY ?? 0;
  const extent = frame.extent ?? 20;

  drawGround(ctx, proj, groundY, extent);
  drawAxes(ctx, proj, groundY, extent);

  // 先画叠加方案，再画当前方案。
  const ordered = [...paints].sort((a, b) => (a.role === 'active' ? 1 : 0) - (b.role === 'active' ? 1 : 0));

  for (const paint of ordered) {
    drawTrack(ctx, proj, paint.model, paint.role === 'active');
  }
  for (const paint of ordered) {
    drawUnreliable(ctx, proj, paint.model);
  }
  for (const paint of ordered) {
    drawPauseMarkers(ctx, proj, paint.model, opts.labels);
    drawEndpoints(ctx, proj, paint.model, opts.labels);
  }
  for (const paint of ordered) {
    drawTargets(ctx, proj, paint.model, opts.labels, groundY);
  }
  for (const paint of ordered) {
    if (paint.role === 'active' && paint.pose.target) {
      drawGazeConnector(ctx, proj, paint.pose);
    }
  }
  for (const paint of ordered) {
    if (paint.drawRig !== false) {
      drawCameraRig(ctx, proj, paint.pose, paint.model.plan.color, paint.role === 'active', frame.rigLength ?? 3, opts.labels);
    }
  }
  if (opts.reticle) drawReticle(ctx, proj.rect);
}

function depthAlpha(z, proj) {
  const ref = proj.focal / 40; // 约对应 40 单位深度
  void ref;
  return clamp(1.25 - z / (proj.focal / 0.028), 0.32, 1);
}

function strokeSegment3D(ctx, proj, a, b, style) {
  const seg = proj.segment(a, b, style.near ?? 0.1);
  if (!seg) return;
  const [p, q] = seg;
  const z = (p.z + q.z) / 2;
  const alpha = style.alpha == null ? 1 : style.alpha * depthAlpha(z, proj);
  const widthPx = style.worldWidth ? clamp(style.worldWidth * ((p.scale + q.scale) / 2), 0.5, 9) : style.width ?? 1.5;
  ctx.save();
  ctx.globalAlpha = clamp(alpha, 0, 1);
  ctx.strokeStyle = style.color;
  ctx.lineWidth = widthPx;
  ctx.lineCap = 'round';
  if (style.dash) ctx.setLineDash(style.dash);
  ctx.beginPath();
  ctx.moveTo(p.x, p.y);
  ctx.lineTo(q.x, q.y);
  ctx.stroke();
  ctx.restore();
}

function drawGround(ctx, proj, groundY, extent) {
  const step = niceStep(extent / 7);
  const R = Math.ceil(extent / step) * step;
  // 地面半透明填充。
  const corners = [
    [-R, groundY, -R],
    [R, groundY, -R],
    [R, groundY, R],
    [-R, groundY, R],
  ].map((p) => proj.project(p));
  if (corners.every(Boolean)) {
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(corners[0].x, corners[0].y);
    for (let i = 1; i < 4; i++) ctx.lineTo(corners[i].x, corners[i].y);
    ctx.closePath();
    ctx.fillStyle = 'rgba(16,42,60,0.35)';
    ctx.fill();
    ctx.restore();
  }
  for (let g = -R; g <= R + 1e-6; g += step) {
    const major = Math.round(g / step) % 5 === 0;
    const color = major ? 'rgba(140,180,210,0.28)' : 'rgba(120,160,190,0.14)';
    strokeSegment3D(ctx, proj, [g, groundY, -R], [g, groundY, R], { color, worldWidth: 0.03, alpha: 1 });
    strokeSegment3D(ctx, proj, [-R, groundY, g], [R, groundY, g], { color, worldWidth: 0.03, alpha: 1 });
  }
}

function niceStep(raw) {
  const pow = 10 ** Math.floor(Math.log10(raw));
  const n = raw / pow;
  const mul = n < 1.5 ? 1 : n < 3.5 ? 2 : n < 7.5 ? 5 : 10;
  return mul * pow;
}

function drawAxes(ctx, proj, groundY, extent) {
  const L = clamp(extent * 0.12, 1.5, 4);
  const o = [0, groundY + 0.02, 0];
  const axes = [
    { v: [L, 0, 0], c: '#ef5350', t: 'X' },
    { v: [0, L, 0], c: '#66bb6a', t: 'Y' },
    { v: [0, 0, L], c: '#42a5f5', t: 'Z' },
  ];
  for (const ax of axes) {
    const end = V.add(o, ax.v);
    strokeSegment3D(ctx, proj, o, end, { color: ax.c, worldWidth: 0.07, alpha: 0.85 });
    const p = proj.project(end);
    if (p) drawTextPill(ctx, ax.t, p.x + 6, p.y - 6, { color: ax.c, bg: 'rgba(8,18,28,0.7)', font: 'bold 10px sans-serif', pad: 3 });
  }
}

function drawTrack(ctx, proj, model, active) {
  const color = model.plan.color;
  const samples = model.track.samples;
  for (let i = 1; i < samples.length; i++) {
    strokeSegment3D(ctx, proj, samples[i - 1], samples[i], {
      color,
      worldWidth: active ? 0.11 : 0.07,
      alpha: active ? 0.95 : 0.5,
    });
  }
  // 控制点方块。
  for (let i = 0; i < model.track.points.length; i++) {
    const p = proj.project(model.track.points[i]);
    if (!p) continue;
    const s = clamp(0.24 * p.scale, 3, 9);
    ctx.save();
    ctx.fillStyle = '#0b1622';
    ctx.strokeStyle = hexRgba(color, active ? 0.95 : 0.55);
    ctx.lineWidth = 1.5;
    ctx.fillRect(p.x - s / 2, p.y - s / 2, s, s);
    ctx.strokeRect(p.x - s / 2, p.y - s / 2, s, s);
    ctx.restore();
  }
}

function drawUnreliable(ctx, proj, model) {
  for (const iv of model.orientation.intervals) {
    const s0 = iv.index0;
    const s1 = iv.index1;
    const ss = model.orientation.samples;
    const pts = [];
    for (let i = s0; i <= s1; i++) {
      const p = proj.project(ss[i].pos);
      if (p) pts.push(p);
    }
    if (pts.length < 2) continue;
    ctx.save();
    ctx.strokeStyle = '#ff5252';
    ctx.lineWidth = 4;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.shadowColor = 'rgba(255,82,82,0.9)';
    ctx.shadowBlur = 10;
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
    ctx.stroke();
    ctx.restore();
    const mid = pts[Math.floor(pts.length / 2)];
    drawTextPill(ctx, '⚠ 不可靠区段', mid.x, mid.y - 16, {
      color: '#ff8a80', bg: 'rgba(60,10,10,0.85)', font: 'bold 11px sans-serif', pad: 5,
    });
  }
}

function drawPauseMarkers(ctx, proj, model, labels) {
  for (const p of model.schedule.pauseSpans) {
    const pos = model.track.pointAtX(p.x, model.track.timingMode);
    const sp = proj.project(pos);
    if (!sp) continue;
    ctx.save();
    ctx.beginPath();
    ctx.arc(sp.x, sp.y, 8, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(255,183,77,0.18)';
    ctx.fill();
    ctx.strokeStyle = '#ffb74d';
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.fillStyle = '#ffd9a0';
    ctx.fillRect(sp.x - 3, sp.y - 3.5, 2, 7);
    ctx.fillRect(sp.x + 1, sp.y - 3.5, 2, 7);
    ctx.restore();
    if (labels) {
      drawTextPill(ctx, `⏸ ${p.label} · ${p.hold.toFixed(1)}s`, sp.x + 12, sp.y + 14, {
        color: '#ffcc80', bg: 'rgba(40,26,8,0.82)', font: '11px sans-serif', pad: 4,
      });
    }
  }
}

function drawEndpoints(ctx, proj, model, labels) {
  const track = model.track;
  const start = track.points[0];
  const end = track.closed ? track.points[0] : track.points[track.points.length - 1];
  const sp0 = proj.project(start);
  if (sp0) {
    markerCircle(ctx, sp0.x, sp0.y, 6, '#66bb6a');
    if (labels) drawTextPill(ctx, track.closed ? '接缝/起点' : '起点', sp0.x - 8, sp0.y + 18, { color: '#a5d6a7', bg: 'rgba(8,26,14,0.82)', font: '11px sans-serif', pad: 4, align: 'right' });
  }
  if (!track.closed) {
    const sp1 = proj.project(end);
    if (sp1) {
      markerCircle(ctx, sp1.x, sp1.y, 6, '#b0bec5');
      if (labels) drawTextPill(ctx, '终点（跳回起点）', sp1.x + 8, sp1.y + 18, { color: '#cfd8dc', bg: 'rgba(20,28,36,0.82)', font: '11px sans-serif', pad: 4 });
    }
  }
}

function markerCircle(ctx, x, y, r, color) {
  ctx.save();
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fillStyle = color;
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle = 'rgba(8,16,24,0.9)';
  ctx.stroke();
  ctx.restore();
}

function drawTargets(ctx, proj, model, labels, groundY = 0) {
  for (const t of model.plan.targets) {
    const p = proj.project(t.position);
    if (!p) continue;
    // 到地面的引垂线（塔/关注点高度可读）。
    const foot = proj.project([t.position[0], groundY, t.position[2]]);
    if (foot) {
      const seg = proj.segment(t.position, [t.position[0], groundY, t.position[2]], { near: 0.1 });
      if (seg) {
        ctx.save();
        ctx.strokeStyle = hexRgba(t.color, 0.35);
        ctx.lineWidth = 1;
        ctx.setLineDash([3, 5]);
        ctx.beginPath();
        ctx.moveTo(seg[0].x, seg[0].y);
        ctx.lineTo(seg[1].x, seg[1].y);
        ctx.stroke();
        ctx.restore();
      }
    }
    const s = clamp(0.5 * p.scale, 5, 15);
    ctx.save();
    ctx.translate(p.x, p.y);
    ctx.rotate(Math.PI / 4);
    ctx.fillStyle = hexRgba(t.color, 0.9);
    ctx.strokeStyle = 'rgba(255,255,255,0.85)';
    ctx.lineWidth = 1.2;
    ctx.fillRect(-s / 2, -s / 2, s, s);
    ctx.strokeRect(-s / 2, -s / 2, s, s);
    ctx.restore();
    if (labels) {
      drawTextPill(ctx, t.name, p.x, p.y - s - 10, {
        color: t.color, bg: 'rgba(8,18,28,0.78)', font: '11px sans-serif', pad: 4,
      });
    }
  }
}

function drawGazeConnector(ctx, proj, pose) {
  if (!pose.target) return;
  const bad = !pose.reliability.reliable;
  const seg = proj.segment(pose.position, pose.target, { near: 0.1 });
  if (!seg) return;
  ctx.save();
  ctx.strokeStyle = bad ? 'rgba(255,90,90,0.85)' : 'rgba(255,213,79,0.75)';
  ctx.lineWidth = 1.4;
  ctx.setLineDash([6, 5]);
  ctx.lineDashOffset = -performance.now() / 60;
  ctx.beginPath();
  ctx.moveTo(seg[0].x, seg[0].y);
  ctx.lineTo(seg[1].x, seg[1].y);
  ctx.stroke();
  ctx.restore();
  const tp = proj.project(pose.target);
  if (tp) {
    ctx.save();
    ctx.strokeStyle = bad ? '#ff5252' : '#ffd54f';
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.arc(tp.x, tp.y, 6, 0, Math.PI * 2);
    ctx.moveTo(tp.x - 10, tp.y);
    ctx.lineTo(tp.x - 4, tp.y);
    ctx.moveTo(tp.x + 4, tp.y);
    ctx.lineTo(tp.x + 10, tp.y);
    ctx.moveTo(tp.x, tp.y - 10);
    ctx.lineTo(tp.x, tp.y - 4);
    ctx.moveTo(tp.x, tp.y + 4);
    ctx.lineTo(tp.x, tp.y + 10);
    ctx.stroke();
    ctx.restore();
  }
}

function drawCameraRig(ctx, proj, pose, color, active, rigLength, labels) {
  const pos = pose.position;
  const o = pose.orientation;
  const f = o.forward;
  const r = o.right;
  const u = o.up;
  const fov = (pose.camera.fovDeg * Math.PI) / 180;
  const L = rigLength;
  const halfH = L * Math.tan(fov / 2);
  const halfW = halfH * clamp(pose.camera.aspect || 1.78, 0.5, 3);
  const near = V.add(pos, V.scale(f, 0.25));
  const farCenter = V.add(pos, V.scale(f, L));
  const corner3 = (sx, sy) =>
    V.add(farCenter, V.add(V.scale(r, sx * halfW), V.scale(u, sy * halfH)));
  const corners3 = [corner3(-1, -1), corner3(1, -1), corner3(1, 1), corner3(-1, 1)];
  const pPos = proj.project(pos);
  const pCorners = corners3.map((c) => proj.project(c));
  const pNear = proj.project(near);
  if (!pPos) return;

  ctx.save();
  if (pCorners.every(Boolean)) {
    // 视锥远端面淡填充。
    ctx.beginPath();
    ctx.moveTo(pCorners[0].x, pCorners[0].y);
    for (let i = 1; i < 4; i++) ctx.lineTo(pCorners[i].x, pCorners[i].y);
    ctx.closePath();
    ctx.fillStyle = hexRgba(color, active ? 0.1 : 0.05);
    ctx.fill();
  }
  ctx.strokeStyle = hexRgba(color, active ? 0.95 : 0.6);
  ctx.lineWidth = active ? 1.6 : 1.2;
  ctx.lineJoin = 'round';
  for (const pc of pCorners) {
    if (!pc) continue;
    ctx.beginPath();
    ctx.moveTo(pPos.x, pPos.y);
    ctx.lineTo(pc.x, pc.y);
    ctx.stroke();
  }
  if (pCorners.every(Boolean)) {
    ctx.beginPath();
    ctx.moveTo(pCorners[0].x, pCorners[0].y);
    for (let i = 1; i < 4; i++) ctx.lineTo(pCorners[i].x, pCorners[i].y);
    ctx.closePath();
    ctx.stroke();
  }
  // 前向箭头。
  const arrowEnd3 = V.add(pos, V.scale(f, L * 0.62));
  const ae = proj.project(arrowEnd3);
  if (pNear && ae) {
    ctx.strokeStyle = hexRgba(color, 1);
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(pNear.x, pNear.y);
    ctx.lineTo(ae.x, ae.y);
    ctx.stroke();
    const ang = Math.atan2(ae.y - pNear.y, ae.x - pNear.x);
    const ah = 7;
    ctx.beginPath();
    ctx.moveTo(ae.x, ae.y);
    ctx.lineTo(ae.x - ah * Math.cos(ang - 0.4), ae.y - ah * Math.sin(ang - 0.4));
    ctx.moveTo(ae.x, ae.y);
    ctx.lineTo(ae.x - ah * Math.cos(ang + 0.4), ae.y - ah * Math.sin(ang + 0.4));
    ctx.stroke();
  }
  // 机位本体。
  ctx.beginPath();
  ctx.arc(pPos.x, pPos.y, active ? 6.5 : 5, 0, Math.PI * 2);
  ctx.fillStyle = color;
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle = '#08121c';
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(pPos.x, pPos.y, 2, 0, Math.PI * 2);
  ctx.fillStyle = '#08121c';
  ctx.fill();
  ctx.restore();

  if (labels) {
    drawTextPill(ctx, `${active ? '机位' : '对比机位'} · ${pose.planName}`, pPos.x + 10, pPos.y - 12, {
      color, bg: 'rgba(8,18,28,0.85)', font: 'bold 11px sans-serif', pad: 5,
    });
  }
}

function drawReticle(ctx, rect) {
  const x = rect.x + rect.w / 2;
  const y = rect.y + rect.h / 2;
  ctx.save();
  ctx.strokeStyle = 'rgba(255,255,255,0.55)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.arc(x, y, 12, 0, Math.PI * 2);
  ctx.moveTo(x - 18, y);
  ctx.lineTo(x - 6, y);
  ctx.moveTo(x + 6, y);
  ctx.lineTo(x + 18, y);
  ctx.moveTo(x, y - 18);
  ctx.lineTo(x, y - 6);
  ctx.moveTo(x, y + 6);
  ctx.lineTo(x, y + 18);
  ctx.stroke();
  ctx.restore();
}

function drawPovHud(ctx, rect, active) {
  ctx.save();
  ctx.font = '11px ui-sans-serif, system-ui, sans-serif';
  ctx.textBaseline = 'middle';
  const lines = [
    `机位视角 · ${active.model.plan.name} · FOV ${active.pose.camera.fovDeg.toFixed(0)}°`,
    `t=${active.pose.time.toFixed(2)}s · ${active.pose.timeline.phase === 'hold' ? `停顿：${active.pose.timeline.pauseLabel ?? ''}` : '移动'}`,
  ];
  let y = rect.y + rect.h - 44;
  for (const line of lines) {
    const w = ctx.measureText(line).width + 14;
    roundRectPath(ctx, rect.x + 12, y, w, 20, 5);
    ctx.fillStyle = 'rgba(8,18,28,0.66)';
    ctx.fill();
    ctx.fillStyle = '#cfe6f5';
    ctx.fillText(line, rect.x + 19, y + 10);
    y += 24;
  }
  ctx.restore();
}

function drawTextPill(ctx, text, x, y, opts = {}) {
  ctx.save();
  ctx.font = opts.font ?? '11px ui-sans-serif, system-ui, sans-serif';
  const pad = opts.pad ?? 4;
  const w = ctx.measureText(text).width + pad * 2;
  const h = 18 + (opts.font?.includes('bold') ? 1 : 0);
  let bx = x;
  let by = y - h / 2;
  if (opts.align === 'right') bx = x - w;
  if (opts.align === 'center') bx = x - w / 2;
  roundRectPath(ctx, bx, by, w, h, 5);
  ctx.fillStyle = opts.bg ?? 'rgba(8,18,28,0.78)';
  ctx.fill();
  ctx.strokeStyle = hexRgba(opts.color ?? '#cfe6f5', 0.35);
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.fillStyle = opts.color ?? '#e7eef4';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, bx + pad, by + h / 2 + 0.5);
  ctx.restore();
  return { w, h };
}
