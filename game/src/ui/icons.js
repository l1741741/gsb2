// 纯 Canvas 2D 矢量图标：所有游戏图标都由图元绘制，不依赖任何图片或网络资源。
// 约定：图标绘制在以 (0,0) 为中心、约 size 像素见方的区域内；调用方负责 translate。

export function roundRectPath(ctx, x, y, w, h, r) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

// 确定性伪随机（装饰用，避免依赖 Math.random 造成重绘闪烁）。
export function hash01(x, y, salt = 0) {
  let h = (x * 374761393 + y * 668265263 + salt * 2246822519) | 0;
  h = (h ^ (h >> 13)) * 1274126177;
  h = h ^ (h >> 16);
  return ((h >>> 0) % 1000) / 1000;
}

export function drawBatteryIcon(ctx, t = 0) {
  // 电池车/电池：外壳 + 电极帽 + 闪电。
  ctx.lineWidth = 2;
  ctx.strokeStyle = '#8fe3b0';
  ctx.fillStyle = 'rgba(20,40,32,0.9)';
  roundRectPath(ctx, -12, -7, 22, 14, 3);
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = '#8fe3b0';
  roundRectPath(ctx, 10, -3.5, 3.5, 7, 1.5);
  ctx.fill();
  const pulse = 0.85 + 0.15 * Math.sin(t / 300);
  ctx.fillStyle = `rgba(255,209,102,${pulse})`;
  ctx.beginPath();
  ctx.moveTo(1, -6);
  ctx.lineTo(-5, 1);
  ctx.lineTo(0, 1);
  ctx.lineTo(-2, 6);
  ctx.lineTo(5, -1);
  ctx.lineTo(0, -1);
  ctx.closePath();
  ctx.fill();
}

export function drawCheckpointIcon(ctx, state = {}) {
  const { progress = 0, need = 2, powered = false } = state;
  const accent = powered ? '#7ff0b0' : '#9fb2c4';
  // 写字板 + 夹子。
  ctx.lineWidth = 2;
  ctx.strokeStyle = accent;
  ctx.fillStyle = powered ? 'rgba(18,46,36,0.92)' : 'rgba(24,34,46,0.92)';
  roundRectPath(ctx, -9, -11, 18, 20, 3);
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = accent;
  roundRectPath(ctx, -4, -14, 8, 4, 1.5);
  ctx.fill();
  // 对勾：进度达到 1 就画一部分？这里用完整勾 + 下方进度点表达确认。
  if (progress > 0) {
    ctx.strokeStyle = '#4ade80';
    ctx.lineWidth = 2.6;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(-5, -1);
    ctx.lineTo(-1, 3.5);
    ctx.lineTo(6, -5);
    ctx.stroke();
  } else {
    ctx.strokeStyle = 'rgba(255,255,255,0.35)';
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(-5, -2);
    ctx.lineTo(5, -2);
    ctx.moveTo(-5, 2.5);
    ctx.lineTo(3, 2.5);
    ctx.stroke();
  }
  // 进度点（画在图标底部内侧）。
  const dots = Math.min(need, 5);
  const gap = 7;
  const startX = -((dots - 1) * gap) / 2;
  for (let i = 0; i < dots; i += 1) {
    ctx.beginPath();
    ctx.arc(startX + i * gap, 13.5, 2.1, 0, Math.PI * 2);
    ctx.fillStyle = i < progress ? '#4ade80' : 'rgba(255,255,255,0.22)';
    ctx.fill();
  }
}

export function drawLampIcon(ctx, state = {}) {
  const { lit = false, t = 0 } = state;
  const color = lit ? '#ffd166' : '#66768a';
  // 灯杆。
  ctx.strokeStyle = lit ? '#c9d6e2' : '#556373';
  ctx.lineWidth = 2.4;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(0, 11);
  ctx.lineTo(0, -2);
  ctx.moveTo(-6, 11);
  ctx.lineTo(6, 11);
  ctx.stroke();
  // 灯头。
  ctx.fillStyle = lit ? '#3a2f12' : '#232c38';
  ctx.strokeStyle = color;
  ctx.lineWidth = 2;
  roundRectPath(ctx, -5, -9, 10, 7, 2.5);
  ctx.fill();
  ctx.stroke();
  if (lit) {
    const glow = 0.55 + 0.25 * Math.sin(t / 240);
    ctx.strokeStyle = `rgba(255,209,102,${glow})`;
    ctx.lineWidth = 2;
    for (const [dx, dy, ex, ey] of [
      [-7, -12, -10, -16], [0, -13, 0, -18], [7, -12, 10, -16],
    ]) {
      ctx.beginPath();
      ctx.moveTo(dx, dy);
      ctx.lineTo(ex, ey);
      ctx.stroke();
    }
    ctx.fillStyle = `rgba(255,209,102,${0.9})`;
    ctx.beginPath();
    ctx.arc(0, -5.5, 2.4, 0, Math.PI * 2);
    ctx.fill();
  }
}

export function drawPumpIcon(ctx, state = {}) {
  const { powered = false, t = 0 } = state;
  const body = powered ? '#274055' : '#232c38';
  const stroke = powered ? '#7fd4ff' : '#556373';
  ctx.lineWidth = 2;
  ctx.fillStyle = body;
  ctx.strokeStyle = stroke;
  roundRectPath(ctx, -10, -6, 18, 14, 3);
  ctx.fill();
  ctx.stroke();
  // 出水管。
  ctx.beginPath();
  ctx.moveTo(8, -1);
  ctx.lineTo(12, -1);
  ctx.lineTo(12, 6);
  ctx.stroke();
  // 叶轮（通电时旋转）。
  ctx.save();
  ctx.translate(-1, 1);
  if (powered) ctx.rotate(t / 120);
  ctx.strokeStyle = powered ? '#bfe9ff' : '#66768a';
  ctx.lineWidth = 1.8;
  for (let i = 0; i < 3; i += 1) {
    ctx.rotate((Math.PI * 2) / 3);
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.quadraticCurveTo(3, -2, 5, -5);
    ctx.stroke();
  }
  ctx.beginPath();
  ctx.arc(0, 0, 2, 0, Math.PI * 2);
  ctx.fillStyle = stroke;
  ctx.fill();
  ctx.restore();
}

export function drawFanIcon(ctx, state = {}) {
  const { powered = false, t = 0 } = state;
  const ring = powered ? '#8fd8ff' : '#556373';
  ctx.strokeStyle = ring;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(0, -1, 11, 0, Math.PI * 2);
  ctx.stroke();
  ctx.save();
  ctx.translate(0, -1);
  if (powered) ctx.rotate(t / 90);
  ctx.fillStyle = powered ? 'rgba(143,216,255,0.85)' : 'rgba(120,135,150,0.6)';
  for (let i = 0; i < 3; i += 1) {
    ctx.rotate((Math.PI * 2) / 3);
    ctx.beginPath();
    ctx.ellipse(0, -5, 3.2, 6, 0.35, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.beginPath();
  ctx.arc(0, 0, 2.4, 0, Math.PI * 2);
  ctx.fillStyle = ring;
  ctx.fill();
  ctx.restore();
  // 底座。
  ctx.strokeStyle = ring;
  ctx.beginPath();
  ctx.moveTo(0, 10);
  ctx.lineTo(0, 13);
  ctx.moveTo(-5, 13);
  ctx.lineTo(5, 13);
  ctx.stroke();
}

export function drawMonitorIcon(ctx, state = {}) {
  const { powered = false, t = 0 } = state;
  ctx.lineWidth = 2;
  ctx.strokeStyle = powered ? '#7fd4ff' : '#556373';
  ctx.fillStyle = powered ? '#103044' : '#202a36';
  roundRectPath(ctx, -11, -9, 22, 14, 2.5);
  ctx.fill();
  ctx.stroke();
  if (powered) {
    const scan = ((t / 60) % 20) - 10;
    ctx.fillStyle = 'rgba(127,212,255,0.25)';
    ctx.fillRect(-9, -7, 18, 2.4);
    ctx.fillStyle = 'rgba(127,212,255,0.9)';
    ctx.fillRect(-8, -4 + (scan > -6 && scan < 3 ? 0 : 0), 12, 1.6);
  } else {
    ctx.strokeStyle = 'rgba(255,255,255,0.25)';
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.moveTo(-7, -3);
    ctx.lineTo(7, -3);
    ctx.stroke();
  }
  ctx.strokeStyle = powered ? '#7fd4ff' : '#556373';
  ctx.beginPath();
  ctx.moveTo(0, 5);
  ctx.lineTo(0, 9);
  ctx.moveTo(-5, 9);
  ctx.lineTo(5, 9);
  ctx.stroke();
}

export function drawSwitchIcon(ctx, state = {}) {
  const { closed = false } = state;
  // 底座 + 两个触点。
  ctx.strokeStyle = '#c9d6e2';
  ctx.lineWidth = 2;
  ctx.fillStyle = '#2a3747';
  roundRectPath(ctx, -12, 6, 24, 6, 2);
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = closed ? '#4ade80' : '#f87171';
  ctx.beginPath();
  ctx.arc(-8, 5, 2.6, 0, Math.PI * 2);
  ctx.arc(8, 5, 2.6, 0, Math.PI * 2);
  ctx.fill();
  // 刀闸刀片：闭合时水平接通，断开时斜起。
  ctx.strokeStyle = closed ? '#4ade80' : '#ffb454';
  ctx.lineWidth = 3;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(-8, 5);
  if (closed) {
    ctx.lineTo(8, 5);
  } else {
    ctx.lineTo(7, -7);
  }
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(-8, 5, 3.2, 0, Math.PI * 2);
  ctx.fillStyle = '#e8f1f8';
  ctx.fill();
}

export function drawContactorIcon(ctx, state = {}) {
  const { closed = false, powered = false } = state;
  // 线圈（左侧锯齿）+ 触点（右侧）。
  ctx.lineWidth = 2;
  ctx.strokeStyle = powered ? '#ffd166' : '#7d8ea0';
  ctx.fillStyle = 'rgba(20,30,42,0.9)';
  roundRectPath(ctx, -12, -11, 24, 22, 4);
  ctx.fill();
  ctx.stroke();
  // 线圈符号。
  ctx.strokeStyle = powered ? '#ffd166' : '#8fa0b2';
  ctx.lineWidth = 1.8;
  ctx.beginPath();
  ctx.moveTo(-9, -5);
  for (let i = 0; i < 3; i += 1) {
    ctx.arc(-7.5 + i * 3, -5, 1.6, Math.PI, 0);
  }
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(-9, -5);
  ctx.lineTo(-9, 5);
  ctx.moveTo(-9, 5);
  ctx.lineTo(-4, 5);
  ctx.stroke();
  // 主触点。
  ctx.strokeStyle = closed ? '#4ade80' : '#f87171';
  ctx.lineWidth = 2.4;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(2, 6);
  ctx.lineTo(9, 6);
  ctx.moveTo(2, -2);
  ctx.lineTo(2, 6);
  if (closed) {
    ctx.moveTo(2, -2);
    ctx.lineTo(9, -2);
    ctx.moveTo(9, -2);
    ctx.lineTo(9, 6);
  } else {
    ctx.moveTo(2, -2);
    ctx.lineTo(8, -8);
  }
  ctx.stroke();
}

export function drawHelmetBadge(ctx, team, selected, t) {
  // 小队徽记：彩色圆底 + 白色安全帽。
  const pulse = selected ? 1 + 0.06 * Math.sin(t / 200) : 1;
  ctx.save();
  ctx.scale(pulse, pulse);
  if (selected) {
    ctx.shadowColor = team.color;
    ctx.shadowBlur = 14;
  }
  ctx.beginPath();
  ctx.arc(0, 0, 15, 0, Math.PI * 2);
  ctx.fillStyle = team.color;
  ctx.fill();
  ctx.shadowBlur = 0;
  ctx.lineWidth = 2.5;
  ctx.strokeStyle = 'rgba(8,14,22,0.85)';
  ctx.stroke();
  // 安全帽。
  ctx.fillStyle = '#f4f8fc';
  ctx.beginPath();
  ctx.arc(0, -1, 7.5, Math.PI, 0);
  ctx.closePath();
  ctx.fill();
  roundRectPath(ctx, -10, -2.5, 20, 3.4, 1.7);
  ctx.fill();
  ctx.fillStyle = 'rgba(8,14,22,0.55)';
  ctx.fillRect(-1.2, -8, 2.4, 6);
  ctx.restore();
}
