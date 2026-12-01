// 时间线诊断图：速度曲线（弧长模式应为平线、停顿处归零；控制点对照模式起伏）、
// 停顿带、不可靠区段红带、凝视关键帧刻度与播放头；点击/拖动可 seek。

import { clamp } from '../core/vec3.js';

export class TimelineChart {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.onSeek = null;
    this._dragging = false;
    this._attach();
    this.resize();
  }

  resize() {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.max(1, this.canvas.clientWidth);
    const h = Math.max(1, this.canvas.clientHeight);
    if (this.canvas.width !== Math.round(w * dpr) || this.canvas.height !== Math.round(h * dpr)) {
      this.canvas.width = Math.round(w * dpr);
      this.canvas.height = Math.round(h * dpr);
    }
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.w = w;
    this.h = h;
    this.padL = 40;
    this.padR = 12;
    this.padT = 16;
    this.padB = 20;
  }

  _attach() {
    const toTime = (e) => {
      const rect = this.canvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const plotW = this.w - this.padL - this.padR;
      const t = clamp((x - this.padL) / plotW, 0, 1) * (this._duration ?? 1);
      this.onSeek?.(t);
    };
    this.canvas.addEventListener('pointerdown', (e) => {
      this._dragging = true;
      this.canvas.setPointerCapture?.(e.pointerId);
      toTime(e);
    });
    this.canvas.addEventListener('pointermove', (e) => {
      if (this._dragging) toTime(e);
    });
    const stop = () => { this._dragging = false; };
    this.canvas.addEventListener('pointerup', stop);
    this.canvas.addEventListener('pointercancel', stop);
  }

  draw(state) {
    this.resize();
    const ctx = this.ctx;
    const { active, overlays = [], time } = state;
    const duration = active.plan.duration;
    this._duration = duration;
    const W = this.w;
    const H = this.h;
    const x0 = this.padL;
    const x1 = W - this.padR;
    const y0 = this.padT;
    const y1 = H - this.padB;
    const plotW = x1 - x0;
    const plotH = y1 - y0;
    const X = (t) => x0 + (clamp(t, 0, duration) / duration) * plotW;

    // 先计算所有曲线的速度最大值，供网格与曲线共用。
    const N = 260;
    const series = [{ model: active, color: active.plan.color, dashed: false, mapT: (t) => t }];
    for (const ov of overlays) {
      series.push({
        model: ov.model,
        color: ov.model.plan.color,
        dashed: true,
        mapT: ov.clock === 'same' ? (t) => Math.min(t, ov.model.plan.duration) : (t) => (t / duration) * ov.model.plan.duration,
      });
    }
    let maxV = 0.001;
    for (const s of series) {
      for (let i = 0; i <= N; i++) {
        const tActive = (duration * i) / N;
        const tOther = s.mapT(tActive);
        maxV = Math.max(maxV, s.model.spatialSpeedAt(tOther));
      }
    }
    this._maxV = maxV * 1.12;
    const Y = (v) => y1 - (clamp(v, 0, this._maxV) / this._maxV) * plotH;

    ctx.clearRect(0, 0, W, H);

    // 背景与网格。
    ctx.fillStyle = 'rgba(10,22,34,0.6)';
    ctx.fillRect(0, 0, W, H);
    ctx.strokeStyle = 'rgba(120,160,190,0.16)';
    ctx.lineWidth = 1;
    ctx.font = '10px ui-sans-serif, system-ui, sans-serif';
    ctx.fillStyle = '#7d97ab';
    for (let i = 0; i <= 4; i++) {
      const y = y0 + (plotH * i) / 4;
      ctx.beginPath();
      ctx.moveTo(x0, y);
      ctx.lineTo(x1, y);
      ctx.stroke();
      const v = this._maxV * (1 - i / 4);
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      ctx.fillText(v.toFixed(1), x0 - 6, y);
    }
    // 时间刻度。
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    for (let i = 0; i <= 4; i++) {
      const t = (duration * i) / 4;
      const x = X(t);
      ctx.strokeStyle = 'rgba(120,160,190,0.1)';
      ctx.beginPath();
      ctx.moveTo(x, y0);
      ctx.lineTo(x, y1);
      ctx.stroke();
      ctx.fillText(`${t.toFixed(0)}s`, x, y1 + 5);
    }

    // 停顿带。
    for (const p of active.schedule.pauseSpans) {
      const a = X(p.tStart);
      const b = X(p.tEnd);
      ctx.fillStyle = 'rgba(255,183,77,0.14)';
      ctx.fillRect(a, y0, Math.max(1, b - a), plotH);
      ctx.strokeStyle = 'rgba(255,183,77,0.5)';
      ctx.beginPath();
      ctx.moveTo(a, y0);
      ctx.lineTo(a, y1);
      ctx.moveTo(b, y0);
      ctx.lineTo(b, y1);
      ctx.stroke();
    }
    // 不可靠区段。
    for (const iv of active.orientation.intervals) {
      const a = X(iv.t0);
      const b = X(iv.t1);
      ctx.fillStyle = 'rgba(255,82,82,0.2)';
      ctx.fillRect(a, y0, Math.max(2, b - a), plotH);
    }
    // 凝视关键帧刻度。
    for (const k of active.gaze.keys) {
      const x = X(k.time);
      ctx.fillStyle = '#ffd54f';
      ctx.beginPath();
      ctx.moveTo(x, y1 + 1);
      ctx.lineTo(x - 3.5, y1 + 8);
      ctx.lineTo(x + 3.5, y1 + 8);
      ctx.closePath();
      ctx.fill();
    }

    // 速度曲线。
    for (const s of series) {
      ctx.save();
      ctx.strokeStyle = s.color;
      ctx.lineWidth = s.dashed ? 1.6 : 2.2;
      ctx.setLineDash(s.dashed ? [5, 4] : []);
      ctx.beginPath();
      for (let i = 0; i <= N; i++) {
        const tActive = (duration * i) / N;
        const v = s.model.spatialSpeedAt(s.mapT(tActive));
        const px = X(tActive);
        const py = Y(v);
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.stroke();
      ctx.restore();
    }

    // 播放头。
    const px = X(time);
    ctx.save();
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.moveTo(px, y0 - 3);
    ctx.lineTo(px, y1);
    ctx.stroke();
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.arc(px, y0 - 3, 3.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    // 图例。
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    let lx = x0 + 6;
    const legend = [
      { c: active.plan.color, t: '速度', dash: false },
      { c: '#ffb74d', t: '停顿', band: true },
      { c: '#ff5252', t: '不可靠', band: true },
      { c: '#ffd54f', t: '凝视关键帧', tri: true },
    ];
    for (const item of legend) {
      ctx.fillStyle = item.c;
      if (item.band) ctx.fillRect(lx, 5, 10, 8);
      else if (item.tri) {
        ctx.beginPath();
        ctx.moveTo(lx + 5, 3);
        ctx.lineTo(lx, 12);
        ctx.lineTo(lx + 10, 12);
        ctx.closePath();
        ctx.fill();
      } else {
        ctx.fillRect(lx, 8, 12, 2.5);
      }
      ctx.fillStyle = '#a9c2d4';
      ctx.font = '10px ui-sans-serif, system-ui, sans-serif';
      ctx.fillText(item.t, lx + 15, 10);
      lx += 15 + ctx.measureText(item.t).width + 12;
    }
  }
}
