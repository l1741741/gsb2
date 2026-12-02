// 棋盘 Canvas 渲染器：把引擎状态画成左右两块层板（左表层 / 右下层）。
// 纯绘制模块：不直接持有游戏状态，所有数据由 drawScene(canvas, model) 传入；
// 实体的平滑移动/换层过渡位置由 UI 控制器算好后放在 model.motion 中。

const MARGIN = 18;
const GAP = 42;
const PAD = 10;
const LABEL_H = 30;
const MAX_LOGICAL_WIDTH = 1180;

const LAYER_STYLE = [
  {
    // 表层：暖石灰
    panelBg: '#1a2233',
    panelBorder: '#3a4a68',
    activeBorder: '#facc15',
    floorA: '#3a445e',
    floorB: '#333d56',
    wallTop: '#9aa3b8',
    wallFace: '#67718b',
    wallDark: '#49536a',
    title: '#fde047',
    badge: '#facc15',
  },
  {
    // 下层：冷青岩
    panelBg: '#11232e',
    panelBorder: '#2f5566',
    activeBorder: '#7dd3fc',
    floorA: '#284451',
    floorB: '#223b47',
    wallTop: '#7198a9',
    wallFace: '#486a7b',
    wallDark: '#33505f',
    title: '#7dd3fc',
    badge: '#7dd3fc',
  },
];

export function computeLayout(level) {
  const tile = Math.floor(Math.min(
    56,
    (MAX_LOGICAL_WIDTH - MARGIN * 2 - GAP - PAD * 4) / (2 * level.width),
  ));
  const boardW = level.width * tile;
  const boardH = level.height * tile;
  const panelW = boardW + PAD * 2;
  const panelH = LABEL_H + boardH + PAD;
  const width = MARGIN * 2 + panelW * 2 + GAP;
  const height = MARGIN * 2 + panelH;
  const panels = [0, 1].map((layer) => {
    const px = MARGIN + layer * (panelW + GAP);
    const py = MARGIN;
    return { layer, x: px, y: py, w: panelW, h: panelH, gx: px + PAD, gy: py + LABEL_H, boardW, boardH };
  });
  return { tile, width, height, panels };
}

function roundRect(ctx, x, y, w, h, r) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

function drawFloorCell(ctx, x, y, size, checker, style) {
  ctx.fillStyle = checker ? style.floorA : style.floorB;
  roundRect(ctx, x + 1, y + 1, size - 2, size - 2, Math.max(3, size * 0.12));
  ctx.fill();
  ctx.strokeStyle = 'rgba(0,0,0,0.22)';
  ctx.lineWidth = 1;
  ctx.stroke();
  // 石板高光
  ctx.fillStyle = 'rgba(255,255,255,0.035)';
  roundRect(ctx, x + 3, y + 3, size - 6, (size - 6) * 0.38, 3);
  ctx.fill();
}

function drawWallBlock(ctx, x, y, size, style) {
  const inset = Math.max(1, size * 0.06);
  const bx = x + inset;
  const by = y + inset;
  const bs = size - inset * 2;
  const grad = ctx.createLinearGradient(bx, by, bx, by + bs);
  grad.addColorStop(0, style.wallTop);
  grad.addColorStop(0.45, style.wallFace);
  grad.addColorStop(1, style.wallDark);
  ctx.fillStyle = grad;
  roundRect(ctx, bx, by, bs, bs, Math.max(3, size * 0.14));
  ctx.fill();
  ctx.strokeStyle = 'rgba(0,0,0,0.45)';
  ctx.lineWidth = 1.5;
  ctx.stroke();
  // 顶面亮边与砖缝
  ctx.strokeStyle = 'rgba(255,255,255,0.28)';
  ctx.lineWidth = 1.4;
  ctx.beginPath();
  ctx.moveTo(bx + bs * 0.18, by + bs * 0.2);
  ctx.lineTo(bx + bs * 0.82, by + bs * 0.2);
  ctx.stroke();
  ctx.strokeStyle = 'rgba(0,0,0,0.28)';
  ctx.beginPath();
  ctx.moveTo(bx + bs * 0.5, by + bs * 0.22);
  ctx.lineTo(bx + bs * 0.5, by + bs * 0.5);
  ctx.moveTo(bx + bs * 0.24, by + bs * 0.58);
  ctx.lineTo(bx + bs * 0.76, by + bs * 0.58);
  ctx.stroke();
}

function drawWindowRegion(ctx, level, panel, win, model, now) {
  const t = model.layout.tile;
  const x = panel.gx + win.x * t;
  const y = panel.gy + win.y * t;
  const w = win.w * t;
  const h = win.h * t;
  const isPulse = model.fx?.pulseWindowId === win.id && now - (model.fx?.swapAt ?? -9999) < 650;
  const active = model.activeWindowId === win.id || isPulse;

  ctx.save();
  ctx.fillStyle = active ? 'rgba(244,114,182,0.12)' : 'rgba(244,114,182,0.05)';
  roundRect(ctx, x + 1, y + 1, w - 2, h - 2, 6);
  ctx.fill();

  ctx.strokeStyle = active ? '#f9a8d4' : 'rgba(244,114,182,0.75)';
  ctx.lineWidth = active ? 3 : 2;
  ctx.setLineDash([8, 6]);
  ctx.lineDashOffset = -now / 45;
  ctx.shadowColor = 'rgba(244,114,182,0.9)';
  ctx.shadowBlur = active ? 16 : 7;
  roundRect(ctx, x + 2, y + 2, w - 4, h - 4, 6);
  ctx.stroke();
  ctx.restore();

  if (isPulse) {
    const age = (now - model.fx.swapAt) / 650;
    ctx.save();
    ctx.globalAlpha = 1 - age;
    ctx.strokeStyle = '#f472b6';
    ctx.lineWidth = 3;
    const expand = age * 14;
    roundRect(ctx, x - expand, y - expand, w + expand * 2, h + expand * 2, 10);
    ctx.stroke();
    ctx.restore();
  }
}

function drawStation(ctx, cx, cy, size, now, highlighted) {
  const r = size * 0.34;
  const pulse = highlighted ? 1 + Math.sin(now / 220) * 0.08 : 1;
  ctx.save();
  ctx.shadowColor = 'rgba(139,92,246,0.95)';
  ctx.shadowBlur = highlighted ? 22 : 12;
  ctx.fillStyle = 'rgba(139,92,246,0.22)';
  ctx.beginPath();
  ctx.arc(cx, cy, r * pulse, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = highlighted ? '#c4b5fd' : '#8b5cf6';
  ctx.lineWidth = 2.5;
  ctx.stroke();
  ctx.shadowBlur = 0;
  const grad = ctx.createRadialGradient(cx - r * 0.3, cy - r * 0.3, r * 0.1, cx, cy, r * 0.72);
  grad.addColorStop(0, '#a78bfa');
  grad.addColorStop(1, '#6d28d9');
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.arc(cx, cy, r * 0.62 * pulse, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#f5f3ff';
  ctx.font = `700 ${Math.round(size * 0.34)}px ui-sans-serif, system-ui, sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('⇄', cx, cy + size * 0.01);
  ctx.restore();
}

function drawPlate(ctx, cx, cy, size, pressed, now) {
  const r = size * 0.3;
  ctx.save();
  if (pressed) {
    ctx.shadowColor = 'rgba(34,211,238,0.95)';
    ctx.shadowBlur = 16 + Math.sin(now / 200) * 4;
    const grad = ctx.createRadialGradient(cx, cy, 1, cx, cy, r);
    grad.addColorStop(0, 'rgba(165,243,252,0.95)');
    grad.addColorStop(1, 'rgba(34,211,238,0.35)');
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fill();
  } else {
    ctx.fillStyle = 'rgba(34,211,238,0.08)';
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.strokeStyle = pressed ? '#a5f3fc' : '#22d3ee';
  ctx.lineWidth = 2.5;
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.stroke();
  ctx.shadowBlur = 0;
  ctx.fillStyle = pressed ? '#083344' : '#67e8f9';
  ctx.beginPath();
  ctx.arc(cx, cy, r * 0.28, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

function drawDoor(ctx, x, y, size, open, now) {
  const cx = x + size / 2;
  const cy = y + size / 2;
  const d = size * 0.82;
  const dx = cx - d / 2;
  const dy = cy - d / 2;
  ctx.save();
  if (open) {
    ctx.shadowColor = 'rgba(34,197,94,0.8)';
    ctx.shadowBlur = 12 + Math.sin(now / 260) * 3;
    ctx.strokeStyle = '#4ade80';
    ctx.lineWidth = 3;
    roundRect(ctx, dx, dy, d, d, 7);
    ctx.stroke();
    ctx.shadowBlur = 0;
    // 两扇门叶退到两侧
    ctx.fillStyle = '#166534';
    roundRect(ctx, dx - 1, dy + 3, d * 0.14, d - 6, 3);
    ctx.fill();
    roundRect(ctx, dx + d - d * 0.14 + 1, dy + 3, d * 0.14, d - 6, 3);
    ctx.fill();
    ctx.strokeStyle = 'rgba(187,247,208,0.9)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(cx - d * 0.16, cy);
    ctx.lineTo(cx + d * 0.1, cy);
    ctx.moveTo(cx + d * 0.1, cy);
    ctx.lineTo(cx - d * 0.02, cy - d * 0.12);
    ctx.moveTo(cx + d * 0.1, cy);
    ctx.lineTo(cx - d * 0.02, cy + d * 0.12);
    ctx.stroke();
  } else {
    const grad = ctx.createLinearGradient(dx, dy, dx, dy + d);
    grad.addColorStop(0, '#dc2626');
    grad.addColorStop(1, '#7f1d1d');
    ctx.fillStyle = grad;
    roundRect(ctx, dx, dy, d, d, 7);
    ctx.fill();
    ctx.strokeStyle = '#f87171';
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.strokeStyle = 'rgba(0,0,0,0.4)';
    ctx.lineWidth = 2;
    for (let i = 1; i <= 3; i += 1) {
      const bx = dx + (d / 4) * i;
      ctx.beginPath();
      ctx.moveTo(bx, dy + 4);
      ctx.lineTo(bx, dy + d - 4);
      ctx.stroke();
    }
    ctx.fillStyle = '#fde68a';
    ctx.beginPath();
    ctx.arc(cx, cy + d * 0.06, d * 0.1, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

function drawExit(ctx, cx, cy, size, now) {
  const d = size * 0.78;
  const x = cx - d / 2;
  const y = cy - d / 2;
  const pulse = 0.5 + Math.sin(now / 300) * 0.5;
  ctx.save();
  ctx.shadowColor = 'rgba(52,211,153,0.9)';
  ctx.shadowBlur = 14 + pulse * 10;
  const grad = ctx.createRadialGradient(cx, cy, 2, cx, cy, d * 0.6);
  grad.addColorStop(0, `rgba(110,231,183,${0.5 + pulse * 0.25})`);
  grad.addColorStop(1, 'rgba(22,163,74,0.12)');
  ctx.fillStyle = grad;
  roundRect(ctx, x, y, d, d, 10);
  ctx.fill();
  ctx.strokeStyle = '#34d399';
  ctx.lineWidth = 3;
  roundRect(ctx, x, y, d, d, 10);
  ctx.stroke();
  ctx.shadowBlur = 0;
  ctx.strokeStyle = '#d1fae5';
  ctx.lineWidth = 3;
  ctx.lineCap = 'round';
  const s = d * 0.26;
  ctx.beginPath();
  ctx.moveTo(cx - s, cy + s * 0.5);
  ctx.lineTo(cx, cy - s * 0.5);
  ctx.lineTo(cx + s, cy + s * 0.5);
  ctx.stroke();
  ctx.restore();
}

function drawBox(ctx, cx, cy, size, glow, now) {
  const d = size * 0.72;
  const x = cx - d / 2;
  const y = cy - d / 2;
  ctx.save();
  ctx.fillStyle = 'rgba(0,0,0,0.35)';
  ctx.beginPath();
  ctx.ellipse(cx, y + d + 3, d * 0.42, d * 0.14, 0, 0, Math.PI * 2);
  ctx.fill();
  if (glow) {
    ctx.shadowColor = 'rgba(34,211,238,0.9)';
    ctx.shadowBlur = 14 + Math.sin(now / 200) * 4;
  }
  const grad = ctx.createLinearGradient(x, y, x, y + d);
  grad.addColorStop(0, '#d98a4f');
  grad.addColorStop(1, '#a85a28');
  ctx.fillStyle = grad;
  roundRect(ctx, x, y, d, d, 6);
  ctx.fill();
  ctx.strokeStyle = '#7c3f16';
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.shadowBlur = 0;
  ctx.strokeStyle = 'rgba(92,45,12,0.75)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(x + 4, y + 4);
  ctx.lineTo(x + d - 4, y + d - 4);
  ctx.moveTo(x + d - 4, y + 4);
  ctx.lineTo(x + 4, y + d - 4);
  ctx.stroke();
  ctx.strokeStyle = 'rgba(255,220,180,0.35)';
  ctx.lineWidth = 1.5;
  roundRect(ctx, x + 3, y + 3, d - 6, d - 6, 4);
  ctx.stroke();
  ctx.restore();
}

function drawPlayer(ctx, cx, cy, size, facing, now, alpha) {
  const r = size * 0.3;
  const bob = Math.sin(now / 180) * size * 0.012;
  cy += bob;
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.fillStyle = 'rgba(0,0,0,0.4)';
  ctx.beginPath();
  ctx.ellipse(cx, cy + r * 0.95, r * 0.85, r * 0.3, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.shadowColor = 'rgba(250,204,21,0.55)';
  ctx.shadowBlur = 14;
  const grad = ctx.createRadialGradient(cx - r * 0.35, cy - r * 0.4, r * 0.15, cx, cy, r * 1.1);
  grad.addColorStop(0, '#fef08a');
  grad.addColorStop(0.6, '#facc15');
  grad.addColorStop(1, '#d97706');
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = '#a16207';
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.shadowBlur = 0;

  // 眼睛朝向
  const dirVec = { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] }[facing] ?? [0, 1];
  const eyeOffsetX = r * 0.34;
  const eyeY = cy - r * 0.12;
  const pupilShift = r * 0.12;
  for (const side of [-1, 1]) {
    const ex = cx + side * eyeOffsetX;
    ctx.fillStyle = '#fff';
    ctx.beginPath();
    ctx.arc(ex, eyeY, r * 0.2, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#1f2937';
    ctx.beginPath();
    ctx.arc(ex + dirVec[0] * pupilShift, eyeY + dirVec[1] * pupilShift, r * 0.1, 0, Math.PI * 2);
    ctx.fill();
  }
  // 小嘴
  ctx.strokeStyle = '#92400e';
  ctx.lineWidth = 1.8;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.arc(cx, cy + r * 0.28, r * 0.22, 0.15 * Math.PI, 0.85 * Math.PI);
  ctx.stroke();
  ctx.restore();
}

function motionPosition(motion, key, logical, now) {
  const visual = motion?.get?.(key);
  if (!visual) return { x: logical.x, y: logical.y, layer: logical.layer, alpha: 1 };
  return visual;
}

export function drawScene(canvas, model) {
  const { level, state, mechanisms, motion, fx } = model;
  const now = fx?.now ?? 0;
  const layout = computeLayout(level);
  model.layout = layout;

  const dpr = Math.min(2, globalThis.devicePixelRatio || 1);
  const pixelW = Math.round(layout.width * dpr);
  const pixelH = Math.round(layout.height * dpr);
  if (canvas.width !== pixelW || canvas.height !== pixelH) {
    canvas.width = pixelW;
    canvas.height = pixelH;
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, layout.width, layout.height);

  // 失败时的整板抖动
  let shakeX = 0;
  let shakeY = 0;
  if (fx?.shakeUntil && now < fx.shakeUntil) {
    const strength = (fx.shakeUntil - now) / 260;
    shakeX = (Math.random() - 0.5) * 7 * strength;
    shakeY = (Math.random() - 0.5) * 5 * strength;
  }
  ctx.save();
  ctx.translate(shakeX, shakeY);

  const styleOf = (layer) => LAYER_STYLE[layer];
  const pressedPlateByPos = new Map(mechanisms.plates.map((p) => [`${p.layer}:${p.x}:${p.y}`, p]));

  for (const panel of layout.panels) {
    const style = styleOf(panel.layer);
    const active = state.player.layer === panel.layer;

    // 面板底
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,0.4)';
    ctx.shadowBlur = 18;
    ctx.shadowOffsetY = 6;
    const panelGrad = ctx.createLinearGradient(panel.x, panel.y, panel.x, panel.y + panel.h);
    panelGrad.addColorStop(0, style.panelBg);
    panelGrad.addColorStop(1, '#0c1320');
    ctx.fillStyle = panelGrad;
    roundRect(ctx, panel.x, panel.y, panel.w, panel.h, 14);
    ctx.fill();
    ctx.restore();

    ctx.strokeStyle = active ? style.activeBorder : style.panelBorder;
    ctx.lineWidth = active ? 2.5 : 1.5;
    if (active) {
      ctx.save();
      ctx.shadowColor = style.activeBorder;
      ctx.shadowBlur = 14;
      roundRect(ctx, panel.x + 0.75, panel.y + 0.75, panel.w - 1.5, panel.h - 1.5, 13);
      ctx.stroke();
      ctx.restore();
    } else {
      roundRect(ctx, panel.x + 0.75, panel.y + 0.75, panel.w - 1.5, panel.h - 1.5, 13);
      ctx.stroke();
    }

    // 面板标题
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = style.title;
    ctx.font = '700 15px ui-sans-serif, system-ui, "PingFang SC", sans-serif';
    ctx.fillText(panel.layer === 0 ? '表层 · TOP' : '下层 · BOTTOM', panel.gx, panel.y + LABEL_H / 2 + 2);
    if (active) {
      ctx.textAlign = 'right';
      ctx.font = '600 12px ui-sans-serif, system-ui, "PingFang SC", sans-serif';
      ctx.fillStyle = style.badge;
      ctx.fillText('● 角色在此层', panel.x + panel.w - PAD, panel.y + LABEL_H / 2 + 2);
    }

    const t = layout.tile;
    const cellPx = (x) => panel.gx + x * t;
    const cellPy = (y) => panel.gy + y * t;

    // 地板
    for (let y = 0; y < level.height; y += 1) {
      for (let x = 0; x < level.width; x += 1) {
        drawFloorCell(ctx, cellPx(x), cellPy(y), t, (x + y) % 2 === 0, style);
      }
    }

    // 窗口填充
    for (const win of level.windows) drawWindowRegion(ctx, level, panel, win, model, now);

    // 墙
    for (let y = 0; y < level.height; y += 1) {
      for (let x = 0; x < level.width; x += 1) {
        if (level.walls[panel.layer][y * level.width + x] === 1) {
          drawWallBlock(ctx, cellPx(x), cellPy(y), t, style);
        }
      }
    }

    // 出口
    for (const exit of level.exits) {
      if (exit.layer !== panel.layer) continue;
      drawExit(ctx, cellPx(exit.x) + t / 2, cellPy(exit.y) + t / 2, t, now);
    }

    // 机关
    for (const plate of mechanisms.plates) {
      if (plate.layer !== panel.layer) continue;
      drawPlate(ctx, cellPx(plate.x) + t / 2, cellPy(plate.y) + t / 2, t, plate.pressed, now);
    }

    // 门
    for (const door of mechanisms.doors) {
      if (door.layer !== panel.layer) continue;
      drawDoor(ctx, cellPx(door.x), cellPy(door.y), t, door.open, now);
    }

    // 交换格（玩家正站在上面时高亮）
    const playerOnStation = level.stations.some(
      (s) => s.layer === state.player.layer && s.x === state.player.x && s.y === state.player.y,
    );
    for (const station of level.stations) {
      if (station.layer !== panel.layer) continue;
      const highlighted = playerOnStation && state.player.layer === panel.layer
        && station.x === state.player.x && station.y === state.player.y;
      drawStation(ctx, cellPx(station.x) + t / 2, cellPy(station.y) + t / 2, t, now, highlighted);
    }

    // 冲突落点标记
    if (fx?.conflicts && now < (fx.conflictAt ?? -9999) + 900) {
      const age = (now - fx.conflictAt) / 900;
      for (const conflict of fx.conflicts) {
        if (conflict.layer !== panel.layer) continue;
        const cx = cellPx(conflict.x) + t / 2;
        const cy = cellPy(conflict.y) + t / 2;
        ctx.save();
        ctx.globalAlpha = 1 - age * 0.6;
        ctx.strokeStyle = '#ef4444';
        ctx.lineWidth = 3;
        ctx.shadowColor = '#ef4444';
        ctx.shadowBlur = 14;
        roundRect(ctx, cellPx(conflict.x) + 2, cellPy(conflict.y) + 2, t - 4, t - 4, 8);
        ctx.stroke();
        ctx.restore();
      }
    }

    // 箱子（带过渡位置）
    for (const box of state.boxes) {
      const pos = motionPosition(motion, box.id, box, now);
      if (pos.layer !== panel.layer || pos.alpha <= 0.02) continue;
      const plate = pressedPlateByPos.get(`${box.layer}:${box.x}:${box.y}`);
      const onPlate = plate?.pressed && plate.by === box.id;
      ctx.save();
      ctx.globalAlpha = pos.alpha;
      drawBox(ctx, cellPx(pos.x) + t / 2, cellPy(pos.y) + t / 2, t, onPlate, now);
      ctx.restore();
    }

    // 角色
    {
      const pos = motionPosition(motion, 'player', state.player, now);
      if (pos.layer === panel.layer && pos.alpha > 0.02) {
        ctx.save();
        ctx.globalAlpha = pos.alpha;
        drawPlayer(ctx, cellPx(pos.x) + t / 2, cellPy(pos.y) + t / 2, t, fx?.facing ?? 'down', now, 1);
        ctx.restore();
      }
    }

    // 窗口描边最后再压一层，保证在墙体之上可见
    ctx.save();
    for (const win of level.windows) {
      const x = panel.gx + win.x * t;
      const y = panel.gy + win.y * t;
      const w = win.w * t;
      const h = win.h * t;
      ctx.strokeStyle = 'rgba(244,114,182,0.9)';
      ctx.lineWidth = 2;
      ctx.setLineDash([8, 6]);
      ctx.lineDashOffset = -now / 45;
      roundRect(ctx, x + 2, y + 2, w - 4, h - 4, 6);
      ctx.stroke();
    }
    ctx.restore();
  }

  ctx.restore();
}
