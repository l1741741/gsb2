/**
 * 会话时间轴条带绘制：源/目标双脚着地区间、过渡窗、冲突区间与播放头。
 * 同时提供指针 x -> 会话时间 的换算，供点击/拖动时间轴寻帧。
 */

                                                                    
import { buildTimelineBands, TIMELINE_ROWS,                   } from './trajectory.js';
import { clamp } from './math.js';

export const TIMELINE_CANVAS_HEIGHT = 196;
export const TL_PAD = { left: 96, right: 28, top: 20, bottom: 38 };
const ROW_H = 15;
const ROW_GAP = 21;
const CONFLICT_ROW_Y = 118;

                                    

export function timelineX(t        , span        , width        )         {
  const plotW = width - TL_PAD.left - TL_PAD.right;
  return TL_PAD.left + (clamp(t, 0, span) / span) * plotW;
}

export function timelineTimeAt(x        , span        , width        )         {
  const plotW = width - TL_PAD.left - TL_PAD.right;
  return clamp((x - TL_PAD.left) / plotW, 0, 1) * span;
}

function niceTickStep(span        , targetTicks = 10)         {
  const raw = span / targetTicks;
  const candidates = [0.05, 0.1, 0.25, 0.5, 1, 2, 5];
  for (const c of candidates) if (c >= raw * 0.7) return c;
  return 5;
}

                                      
                         
                        
                                
            
 

export function drawTimeline(ctx     , width        , input                     )       {
  const { session, bands, conflicts, t } = input;
  const span = session.span;
  const height = TIMELINE_CANVAS_HEIGHT;

  ctx.save();
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = '#0d1b28';
  ctx.fillRect(0, 0, width, height);

  // 过渡窗口底色
  const ts0 = timelineX(session.tSwitch, span, width);
  const ts1 = timelineX(session.tSwitch + session.cfg.duration, span, width);
  ctx.fillStyle = 'rgba(120,170,220,0.10)';
  ctx.fillRect(ts0, TL_PAD.top - 6, ts1 - ts0, CONFLICT_ROW_Y + ROW_H - (TL_PAD.top - 6));
  ctx.strokeStyle = 'rgba(159,180,199,0.5)';
  ctx.setLineDash([4, 4]);
  ctx.lineWidth = 1;
  for (const x of [ts0, ts1]) {
    ctx.beginPath();
    ctx.moveTo(x, TL_PAD.top - 6);
    ctx.lineTo(x, CONFLICT_ROW_Y + ROW_H + 4);
    ctx.stroke();
  }
  ctx.setLineDash([]);
  ctx.fillStyle = '#9fb4c7';
  ctx.font = '11px ui-sans-serif, system-ui, sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText('切换', ts0 + 4, TL_PAD.top + 4);
  ctx.fillText('过渡结束', ts1 + 4, TL_PAD.top + 4);

  // 行标签与行底纹
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  TIMELINE_ROWS.forEach((row, i) => {
    const y = 30 + i * ROW_GAP;
    ctx.fillStyle = row.color;
    ctx.font = '600 11px ui-sans-serif, system-ui, sans-serif';
    ctx.fillText(row.label, TL_PAD.left - 12, y + ROW_H / 2);
    ctx.fillStyle = 'rgba(255,255,255,0.03)';
    ctx.fillRect(TL_PAD.left, y, width - TL_PAD.left - TL_PAD.right, ROW_H);
  });

  // 着地区间条带
  for (const band of bands) {
    const x0 = timelineX(band.start, span, width);
    const x1 = timelineX(band.end, span, width);
    const rowIndex = TIMELINE_ROWS.findIndex((r) => r.key === (band.id.split('-').slice(0, 2).join('-')));
    const y = 30 + (rowIndex >= 0 ? rowIndex : band.row) * ROW_GAP;
    ctx.fillStyle = band.color;
    ctx.globalAlpha = 0.82;
    ctx.fillRect(x0, y, Math.max(2, x1 - x0), ROW_H);
    ctx.globalAlpha = 1;
  }

  // 锚点窗口金色描边 / 目标落点窗口紫色描边
  if (session.anchor) {
    const a = session.anchor;
    const rowIndex = TIMELINE_ROWS.findIndex((r) => r.clip === 'source' && r.foot === a.foot);
    const y = 30 + rowIndex * ROW_GAP;
    ctx.strokeStyle = '#ffd166';
    ctx.lineWidth = 2;
    ctx.strokeRect(
      timelineX(a.windowStart, span, width),
      y - 1,
      Math.max(2, timelineX(a.windowEnd, span, width) - timelineX(a.windowStart, span, width)),
      ROW_H + 2,
    );
  }
  if (session.targetLandingPin) {
    const p = session.targetLandingPin;
    const rowIndex = TIMELINE_ROWS.findIndex((r) => r.clip === 'target' && r.foot === p.foot);
    const y = 30 + rowIndex * ROW_GAP;
    ctx.strokeStyle = '#c792ea';
    ctx.lineWidth = 2;
    ctx.strokeRect(
      timelineX(p.windowStart, span, width),
      y - 1,
      Math.max(2, timelineX(p.windowEnd, span, width) - timelineX(p.windowStart, span, width)),
      ROW_H + 2,
    );
  }

  // 冲突行
  ctx.textAlign = 'right';
  ctx.fillStyle = '#ff3b5c';
  ctx.font = '600 11px ui-sans-serif, system-ui, sans-serif';
  ctx.fillText('双脚约束冲突', TL_PAD.left - 12, CONFLICT_ROW_Y + ROW_H / 2);
  ctx.fillStyle = 'rgba(255,59,92,0.10)';
  ctx.fillRect(TL_PAD.left, CONFLICT_ROW_Y, width - TL_PAD.left - TL_PAD.right, ROW_H);
  for (const c of conflicts) {
    const x0 = timelineX(c.start, span, width);
    const x1 = timelineX(c.end, span, width);
    ctx.fillStyle = 'rgba(255,59,92,0.85)';
    ctx.fillRect(x0, CONFLICT_ROW_Y, Math.max(3, x1 - x0), ROW_H);
    ctx.fillStyle = '#ffd7de';
    ctx.font = '10px ui-sans-serif, system-ui, sans-serif';
    ctx.textAlign = 'left';
    if (x1 - x0 > 46) ctx.fillText(`Δ根 ${c.peakGap.toFixed(2)}m`, x0 + 4, CONFLICT_ROW_Y + ROW_H / 2);
  }

  // 时间刻度
  const step = niceTickStep(span);
  ctx.strokeStyle = '#3d6480';
  ctx.fillStyle = '#6f8ca3';
  ctx.font = '10px ui-sans-serif, system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  const axisY = height - TL_PAD.bottom + 10;
  ctx.beginPath();
  ctx.moveTo(TL_PAD.left, axisY);
  ctx.lineTo(width - TL_PAD.right, axisY);
  ctx.stroke();
  for (let tick = 0; tick <= span + 1e-9; tick += step) {
    const x = timelineX(tick, span, width);
    ctx.beginPath();
    ctx.moveTo(x, axisY);
    ctx.lineTo(x, axisY + 4);
    ctx.stroke();
    ctx.fillText(`${Number(tick.toFixed(2))}s`, x, axisY + 6);
  }

  // 播放头
  const px = timelineX(t, span, width);
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  ctx.moveTo(px, TL_PAD.top - 8);
  ctx.lineTo(px, axisY + 2);
  ctx.stroke();
  ctx.fillStyle = '#ffffff';
  ctx.beginPath();
  ctx.moveTo(px - 5, TL_PAD.top - 12);
  ctx.lineTo(px + 5, TL_PAD.top - 12);
  ctx.lineTo(px, TL_PAD.top - 4);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = 'rgba(255,255,255,0.92)';
  ctx.font = '600 11px ui-sans-serif, system-ui, sans-serif';
  ctx.textAlign = 'center';
  const pillText = `t=${t.toFixed(2)}s`;
  const pillW = ctx.measureText(pillText).width + 12;
  ctx.fillStyle = 'rgba(255,255,255,0.14)';
  ctx.fillRect(px - pillW / 2, axisY + 20, pillW, 18);
  ctx.fillStyle = '#e7eef4';
  ctx.textBaseline = 'middle';
  ctx.fillText(pillText, px, axisY + 29);

  ctx.restore();
}

/** 便捷：构建时间轴输入（bands 由 buildTimelineBands 得到）。 */
export function buildTimelineInput(session               , conflicts                    , t        )                      {
  return { session, bands: buildTimelineBands(session), conflicts, t };
}
