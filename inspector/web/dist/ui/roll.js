                                                              
                                               
                                                      

/**
 * 时间轴 Canvas 渲染器（纯绘制 + 命中测试，不持有状态）。
 * X 轴唯一坐标是「播放器时间 ms」：拍线 / 音符 / 停拍色带 / 播放头都用
 * Timeline.timeAtTick 换算后的时间定位，保证与规则、走带完全同源。
 */

export const ROLL_GUTTER = 80;
export const ROLL_RULER_H = 48;
const LANE_BOTTOM_PAD = 10;

                           
                         
                     
                
                 
                  
                  
                            
                     
                          
                                        
                           
                  
                         
 

                             
                 
                 
                    
                  
                     
                                  
                                 
                                              
                                                                                   
 

export function computeLayout(view                                                                                )             {
  const { width, height, startMs, pxPerMs, visibleTrackIds } = view;
  const gutter = ROLL_GUTTER;
  const rulerH = ROLL_RULER_H;
  const plotWidth = Math.max(10, width - gutter - 8);
  const laneTop = rulerH;
  const laneHeight = Math.max(34, (height - rulerH - LANE_BOTTOM_PAD) / Math.max(1, visibleTrackIds.length));
  const xOfTime = (ms        )         => gutter + (ms - startMs) * pxPerMs;
  const timeOfX = (x        )         => startMs + (x - gutter) / pxPerMs;
  const laneCenterY = (trackIndex        )         => laneTop + laneHeight * trackIndex + laneHeight / 2;
  const laneRect = (trackIndex        ) => ({ x: 0, y: laneTop + laneHeight * trackIndex, w: width, h: laneHeight });
  return { gutter, rulerH, plotWidth, laneTop, laneHeight, xOfTime, timeOfX, laneCenterY, laneRect };
}

const TRACK_FALLBACK_COLORS = ['#ff6b81', '#4dd0e1', '#81c784', '#ffd54f', '#b388ff', '#ff8a65', '#4db6ac', '#f06292'];

export function trackColor(chart                 , trackId        , index        )         {
  const track = chart.tracks.find((t) => t.id === trackId);
  return track?.color ?? TRACK_FALLBACK_COLORS[index % TRACK_FALLBACK_COLORS.length]          ;
}

function rgba(hex        , alpha        )         {
  const match = /^#?([0-9a-f]{6})$/i.exec(hex);
  if (!match) return hex;
  const value = Number.parseInt(match[1]          , 16);
  const r = (value >> 16) & 255;
  const g = (value >> 8) & 255;
  const b = value & 255;
  return `rgba(${r},${g},${b},${alpha})`;
}

function roundRectPath(ctx                          , x        , y        , w        , h        , radius        )       {
  const r = Math.min(radius, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function textWidth(ctx                          , text        )         {
  try {
    return ctx.measureText(text).width || text.length * 7;
  } catch {
    return text.length * 7;
  }
}

function drawPill(
  ctx                          ,
  text        ,
  centerX        ,
  centerY        ,
  bg        ,
  fg = '#ffffff',
)       {
  ctx.save();
  ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, monospace';
  const w = textWidth(ctx, text) + 14;
  const h = 18;
  const x = centerX - w / 2;
  const y = centerY - h / 2;
  roundRectPath(ctx, x, y, w, h, 9);
  ctx.fillStyle = bg;
  ctx.fill();
  ctx.fillStyle = fg;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, centerX, centerY + 0.5);
  ctx.restore();
}

function chooseTimeStep(pxPerMs        )         {
  const candidates = [50, 100, 250, 500, 1000, 2000, 5000, 10000];
  for (const step of candidates) {
    if (step * pxPerMs >= 84) return step;
  }
  return 10000;
}

export function renderRoll(ctx                          , view          )             {
  const { chart, timeline, width, height } = view;
  const layout = computeLayout(view);
  const { gutter, rulerH, xOfTime } = layout;

  // ---- 背景 ----
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = '#0e1a26';
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = '#0b1520';
  ctx.fillRect(0, 0, gutter, height);
  ctx.fillStyle = '#122334';
  ctx.fillRect(gutter, 0, width - gutter, rulerH);
  ctx.strokeStyle = 'rgba(120,170,210,0.25)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(gutter + 0.5, 0);
  ctx.lineTo(gutter + 0.5, height);
  ctx.stroke();

  const tMin = view.startMs;
  const tMax = view.startMs + layout.plotWidth / view.pxPerMs;

  // ---- 停拍色带（播放器时间宽度；谱面在此区间锁定） ----
  for (const band of timeline.stopBands) {
    const x1 = xOfTime(band.entryTimeMs);
    const x2 = xOfTime(band.exitTimeMs);
    if (x2 < gutter || x1 > width) continue;
    ctx.save();
    ctx.fillStyle = 'rgba(255,193,7,0.12)';
    ctx.fillRect(x1, 0, Math.max(2, x2 - x1), height);
    ctx.beginPath();
    ctx.rect(x1, 0, x2 - x1, height);
    ctx.clip();
    ctx.strokeStyle = 'rgba(255,193,7,0.22)';
    ctx.lineWidth = 1;
    for (let x = x1 - height; x < x2 + height; x += 12) {
      ctx.beginPath();
      ctx.moveTo(x, height);
      ctx.lineTo(x + height, 0);
      ctx.stroke();
    }
    ctx.restore();
    ctx.strokeStyle = 'rgba(255,193,7,0.75)';
    ctx.setLineDash([5, 4]);
    ctx.beginPath();
    ctx.moveTo(x1, 0);
    ctx.lineTo(x1, height);
    ctx.moveTo(x2, 0);
    ctx.lineTo(x2, height);
    ctx.stroke();
    ctx.setLineDash([]);
    const label = `停拍 ${band.durationMs}ms · 锁 tick${band.tick}`;
    if (x2 - x1 > 56) {
      drawPill(ctx, label, (x1 + x2) / 2, rulerH + 12, 'rgba(120,84,0,0.92)', '#ffe9a8');
    } else if (x2 > gutter + 4) {
      drawPill(ctx, '停拍', x1 + 26, rulerH + 12, 'rgba(120,84,0,0.92)', '#ffe9a8');
    }
  }

  // ---- 播放器时间刻度 ----
  const step = chooseTimeStep(view.pxPerMs);
  ctx.save();
  ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.fillStyle = '#7fa6c4';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  const firstTick = Math.ceil(tMin / step) * step;
  for (let t = firstTick; t <= tMax; t += step) {
    const x = xOfTime(t);
    if (x < gutter - 1 || x > width + 1) continue;
    ctx.strokeStyle = 'rgba(140,190,230,0.10)';
    ctx.beginPath();
    ctx.moveTo(x + 0.5, rulerH);
    ctx.lineTo(x + 0.5, height);
    ctx.stroke();
    const label = step >= 1000 ? `${(t / 1000).toFixed(0)}s` : step >= 250 ? `${(t / 1000).toFixed(1)}s` : `${(t / 1000).toFixed(2)}s`;
    ctx.fillText(label, x, 3);
    ctx.strokeStyle = 'rgba(140,190,230,0.4)';
    ctx.beginPath();
    ctx.moveTo(x + 0.5, rulerH - 6);
    ctx.lineTo(x + 0.5, rulerH);
    ctx.stroke();
  }
  ctx.restore();

  // ---- 拍线（谱面拍数）+ 拍号 ----
  const div = chart.divisions;
  ctx.save();
  ctx.font = '600 10px ui-sans-serif, system-ui, sans-serif';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  for (let beat = 0; beat * div <= chart.endTick; beat += 1) {
    const tick = beat * div;
    const x = xOfTime(timeline.timeAtTick(tick));
    if (x < gutter - 1 || x > width + 1) continue;
    ctx.strokeStyle = 'rgba(150,205,245,0.28)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x + 0.5, rulerH);
    ctx.lineTo(x + 0.5, height);
    ctx.stroke();
    ctx.fillStyle = '#a9d4f2';
    ctx.fillText(`第${beat + 1}拍`, x + 3, rulerH - 31);
  }
  // 拍内整数格的淡网格（格子间距足够时）
  ctx.strokeStyle = 'rgba(150,205,245,0.07)';
  for (let tick = 1; tick <= chart.endTick; tick += 1) {
    if (tick % div === 0) continue;
    const x = xOfTime(timeline.timeAtTick(tick));
    if (x < gutter || x > width) continue;
    ctx.beginPath();
    ctx.moveTo(x + 0.5, rulerH);
    ctx.lineTo(x + 0.5, height);
    ctx.stroke();
  }
  ctx.restore();

  // ---- 速度变化标记 ----
  for (const change of chart.tempoChanges) {
    const x = xOfTime(timeline.timeAtTick(change.tick));
    if (x < gutter - 1 || x > width + 1) continue;
    ctx.save();
    ctx.strokeStyle = 'rgba(201,167,255,0.65)';
    ctx.lineWidth = 1.5;
    ctx.setLineDash([6, 4]);
    ctx.beginPath();
    ctx.moveTo(x, rulerH);
    ctx.lineTo(x, height);
    ctx.stroke();
    ctx.setLineDash([]);
    drawPill(ctx, `♩=${change.bpm}`, x, rulerH - 11, 'rgba(76,48,120,0.92)', '#e6d6ff');
    ctx.restore();
  }

  // ---- 轨道行背景与标签 ----
  const visibleSet = new Set(view.visibleTrackIds);
  view.visibleTrackIds.forEach((trackId, index) => {
    const track = chart.tracks.find((t) => t.id === trackId);
    const rect = layout.laneRect(index);
    const color = trackColor(chart, trackId, chart.tracks.findIndex((t) => t.id === trackId));
    ctx.fillStyle = index % 2 === 0 ? 'rgba(255,255,255,0.025)' : 'rgba(255,255,255,0.005)';
    ctx.fillRect(rect.x, rect.y, rect.w, rect.h);
    ctx.strokeStyle = 'rgba(140,180,210,0.14)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, rect.y + 0.5);
    ctx.lineTo(width, rect.y + 0.5);
    ctx.stroke();

    const cy = layout.laneCenterY(index);
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(14, cy, 5, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#dcebf5';
    ctx.font = '600 12px ui-sans-serif, system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    const name = track?.name ?? trackId;
    ctx.save();
    ctx.beginPath();
    ctx.rect(24, cy - 11, gutter - 30, 22);
    ctx.clip();
    ctx.fillText(name, 26, cy);
    ctx.restore();
  });

  // ---- 问题区域高亮（先画，压在音符下） ----
  const selectedIssue = view.issues.find((issue) => issue.id === view.selectedIssueId) ?? null;
  if (selectedIssue?.region && visibleSet.has(selectedIssue.trackId)) {
    const trackIndex = view.visibleTrackIds.indexOf(selectedIssue.trackId);
    const rect = layout.laneRect(trackIndex);
    const x1 = xOfTime(selectedIssue.region.startMs);
    const x2 = xOfTime(selectedIssue.region.endMs);
    const color = selectedIssue.kind === 'judge-gap' ? '#ffb74d' : '#ff5252';
    ctx.save();
    ctx.fillStyle = rgba(color, 0.14);
    ctx.fillRect(x1, rect.y + 2, Math.max(4, x2 - x1), rect.h - 4);
    ctx.strokeStyle = rgba(color, 0.8);
    ctx.setLineDash([4, 3]);
    ctx.strokeRect(x1, rect.y + 2, Math.max(4, x2 - x1), rect.h - 4);
    ctx.restore();
  }

  // ---- 音符 ----
  const highlightSet = new Set(view.highlightedNoteIds);
  const notesByTrack = new Map                     ();
  for (const note of chart.notes) {
    if (!visibleSet.has(note.trackId)) continue;
    const list = notesByTrack.get(note.trackId) ?? [];
    list.push(note);
    notesByTrack.set(note.trackId, list);
  }

  const drawNoteShape = (note           , trackIndex        )       => {
    const color = trackColor(chart, note.trackId, chart.tracks.findIndex((t) => t.id === note.trackId));
    const cy = layout.laneCenterY(trackIndex);
    const laneH = layout.laneHeight;
    const selected = note.id === view.selectedNoteId;
    const highlighted = highlightSet.has(note.id);
    const issueColor = selectedIssue && selectedIssue.noteIds.includes(note.id)
      ? (selectedIssue.kind === 'judge-gap' ? '#ffb74d' : '#ff5252')
      : '#7dd3fc';

    ctx.save();
    if (selected) {
      ctx.shadowColor = '#ffffff';
      ctx.shadowBlur = 14;
    } else if (highlighted) {
      ctx.shadowColor = issueColor;
      ctx.shadowBlur = 10;
    }

    if (note.type === 'hold' && note.endTick !== undefined) {
      const x1 = xOfTime(timeline.timeAtTick(note.tick));
      const x2 = xOfTime(timeline.timeAtTick(note.endTick));
      const barH = Math.max(12, Math.min(26, laneH * 0.34));
      const y = cy - barH / 2;
      roundRectPath(ctx, x1, y, Math.max(barH, x2 - x1), barH, barH / 2);
      ctx.fillStyle = rgba(color, 0.42);
      ctx.fill();
      ctx.lineWidth = selected || highlighted ? 2.5 : 1.5;
      ctx.strokeStyle = selected ? '#ffffff' : highlighted ? issueColor : rgba(color, 0.95);
      ctx.stroke();
      // 头尾判定点
      ctx.shadowBlur = 0;
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(x1, cy, barH / 2 + 1, 0, Math.PI * 2);
      ctx.fill();
      ctx.beginPath();
      ctx.arc(x2, cy, barH / 2 + 1, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = selected ? '#ffffff' : rgba('#0b1520', 0.8);
      ctx.lineWidth = 1.5;
      ctx.stroke();
    } else {
      const x = xOfTime(timeline.timeAtTick(note.tick));
      const size = Math.max(14, Math.min(30, laneH * 0.42));
      const y = cy - size / 2;
      roundRectPath(ctx, x - size / 2, y, size, size, 7);
      ctx.fillStyle = color;
      ctx.fill();
      ctx.lineWidth = selected || highlighted ? 2.5 : 1.5;
      ctx.strokeStyle = selected ? '#ffffff' : highlighted ? issueColor : 'rgba(255,255,255,0.85)';
      ctx.stroke();
    }
    ctx.restore();
  };

  // 先画长按再画点按，保证点按在最上层
  for (const trackId of view.visibleTrackIds) {
    const trackIndex = view.visibleTrackIds.indexOf(trackId);
    const notes = notesByTrack.get(trackId) ?? [];
    for (const note of notes) if (note.type === 'hold') drawNoteShape(note, trackIndex);
    for (const note of notes) if (note.type === 'tap') drawNoteShape(note, trackIndex);
  }

  // ---- 全部问题的小标记 + 选中问题的证据标注 ----
  for (const issue of view.issues) {
    if (!visibleSet.has(issue.trackId)) continue;
    const trackIndex = view.visibleTrackIds.indexOf(issue.trackId);
    const cy = layout.laneRect(trackIndex).y + 12;
    const x = xOfTime(issue.anchorTimeMs);
    const color = issue.kind === 'judge-gap' ? '#ffb74d' : '#ff5252';
    ctx.save();
    ctx.fillStyle = color;
    ctx.strokeStyle = '#0b1520';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(x, cy - 6);
    ctx.lineTo(x + 6, cy + 5);
    ctx.lineTo(x - 6, cy + 5);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }

  if (selectedIssue && visibleSet.has(selectedIssue.trackId)) {
    const trackIndex = view.visibleTrackIds.indexOf(selectedIssue.trackId);
    const lane = layout.laneRect(trackIndex);
    const color = selectedIssue.kind === 'judge-gap' ? '#ffb74d' : '#ff5252';
    const noteA = chart.notes.find((n) => n.id === selectedIssue.noteIds[0]);
    const noteB = chart.notes.find((n) => n.id === selectedIssue.noteIds[1]);
    if (selectedIssue.kind === 'judge-gap' && noteA && noteB) {
      const xA = xOfTime(timeline.timeAtTick(noteA.tick));
      const xB = xOfTime(timeline.timeAtTick(noteB.tick));
      const y = lane.y + lane.h - 12;
      ctx.save();
      ctx.strokeStyle = color;
      ctx.lineWidth = 2;
      drawDoubleArrow(ctx, xA, y, xB);
      ctx.restore();
      const delta = selectedIssue.evidence.actualDeltaMs ?? 0;
      const threshold = selectedIssue.evidence.thresholdMs;
      drawPill(
        ctx,
        `Δ=${formatDelta(delta)}ms${threshold !== undefined ? ` < ${threshold}ms` : ''}`,
        (xA + xB) / 2,
        y - 14,
        'rgba(60,32,0,0.95)',
        '#ffd9a8',
      );
    } else if (selectedIssue.kind === 'hold-overlap') {
      drawPill(ctx, `重叠 ${selectedIssue.evidence.values['重叠格数'] ?? '?'} 格`,
        xOfTime(selectedIssue.anchorTimeMs) + 60, lane.y + lane.h / 2, 'rgba(80,12,12,0.95)', '#ffc9c9');
    } else if (selectedIssue.kind === 'tap-in-hold' && noteA && noteB) {
      const tap = noteB.type === 'tap' ? noteB : noteA;
      const tx = xOfTime(timeline.timeAtTick(tap.tick));
      drawPill(ctx, `夹点 距头 ${formatDelta(selectedIssue.evidence.actualDeltaMs ?? 0)}ms`,
        tx, lane.y + 14, 'rgba(80,12,12,0.95)', '#ffc9c9');
    }
  }

  // ---- 齐奏高亮环（非选中问题时也提示跨轨同刻） ----
  for (const unison of view.unisons) {
    const x = xOfTime(unison.timeMs);
    if (x < gutter || x > width) continue;
    ctx.save();
    ctx.strokeStyle = 'rgba(125,211,252,0.55)';
    ctx.lineWidth = 1.5;
    ctx.setLineDash([2, 3]);
    ctx.beginPath();
    ctx.moveTo(x, rulerH);
    ctx.lineTo(x, height);
    ctx.stroke();
    ctx.restore();
  }

  // ---- 播放头 ----
  const px = xOfTime(view.playheadMs);
  if (px >= gutter - 2 && px <= width + 2) {
    ctx.save();
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 2;
    ctx.shadowColor = 'rgba(255,255,255,0.8)';
    ctx.shadowBlur = 8;
    ctx.beginPath();
    ctx.moveTo(px, 0);
    ctx.lineTo(px, height);
    ctx.stroke();
    ctx.shadowBlur = 0;
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.moveTo(px - 7, 0);
    ctx.lineTo(px + 7, 0);
    ctx.lineTo(px, 9);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  return layout;
}

function formatDelta(value        )         {
  const rounded = Math.round(value * 1000) / 1000;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

function drawDoubleArrow(ctx                          , x1        , y        , x2        )       {
  const left = Math.min(x1, x2);
  const right = Math.max(x1, x2);
  ctx.beginPath();
  ctx.moveTo(left, y);
  ctx.lineTo(right, y);
  ctx.stroke();
  const head = 6;
  ctx.beginPath();
  ctx.moveTo(left, y);
  ctx.lineTo(left + head, y - 4);
  ctx.lineTo(left + head, y + 4);
  ctx.closePath();
  ctx.fillStyle = ctx.strokeStyle          ;
  ctx.fill();
  ctx.beginPath();
  ctx.moveTo(right, y);
  ctx.lineTo(right - head, y - 4);
  ctx.lineTo(right - head, y + 4);
  ctx.closePath();
  ctx.fill();
}

/** 指针坐标（CSS 像素，相对 canvas）→ 命中的音符；未命中返回 null。 */
export function hitTestNote(view          , x        , y        )                   {
  const layout = computeLayout(view);
  if (x < layout.gutter) return null;
  const trackIndex = Math.floor((y - layout.laneTop) / layout.laneHeight);
  if (trackIndex < 0 || trackIndex >= view.visibleTrackIds.length) return null;
  const trackId = view.visibleTrackIds[trackIndex]          ;
  const cy = layout.laneCenterY(trackIndex);
  const laneH = layout.laneHeight;
  const notes = view.chart.notes.filter((note) => note.trackId === trackId);
  // 后绘制的在上层：倒序命中
  for (let i = notes.length - 1; i >= 0; i -= 1) {
    const note = notes[i]             ;
    if (note.type === 'hold' && note.endTick !== undefined) {
      const x1 = layout.xOfTime(view.timeline.timeAtTick(note.tick));
      const x2 = layout.xOfTime(view.timeline.timeAtTick(note.endTick));
      const barH = Math.max(12, Math.min(26, laneH * 0.34));
      if (x >= Math.min(x1, x2) - 6 && x <= Math.max(x1, x2) + 6 && Math.abs(y - cy) <= barH / 2 + 8) {
        return note;
      }
    } else {
      const nx = layout.xOfTime(view.timeline.timeAtTick(note.tick));
      const size = Math.max(14, Math.min(30, laneH * 0.42));
      if (Math.abs(x - nx) <= size / 2 + 5 && Math.abs(y - cy) <= size / 2 + 5) return note;
    }
  }
  return null;
}
