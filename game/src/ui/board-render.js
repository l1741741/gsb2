// 棋盘 Canvas 渲染与指针命中测试。纯绘制模块：从 level + state + ui 推导画面，
// 不持有交互状态（交互由 app.js 处理）。逻辑坐标固定每格 CELL 像素，
// 外层按设备像素比缩放，指针坐标由 app 换算到逻辑坐标。

import { edgeKey, terrainAt } from '../engine/terrain.js';
import {
  drawBatteryIcon,
  drawCheckpointIcon,
  drawContactorIcon,
  drawFanIcon,
  drawHelmetBadge,
  drawLampIcon,
  drawMonitorIcon,
  drawPumpIcon,
  drawSwitchIcon,
  hash01,
  roundRectPath,
} from './icons.js';

export const CELL = 64;
export const BADGE_RADIUS = 15;
// 棋盘底部留出标签沟槽，保证底行设备的 id 标签不会被画布边缘裁切。
export const LABEL_GUTTER = 18;

export function boardSize(level) {
  return { width: level.cols * CELL, height: level.rows * CELL + LABEL_GUTTER };
}

// 网格区域尺寸（不含底部标签沟槽）。
export function gridSize(level) {
  return { width: level.cols * CELL, height: level.rows * CELL };
}

export function cellCenter(x, y) {
  return { x: x * CELL + CELL / 2, y: y * CELL + CELL / 2 };
}

// 小队徽记在格子内的角落实位，避免遮住设备图标。
export function badgeOffset(teamId) {
  return teamId === 'B' ? { dx: -16, dy: -16 } : { dx: 16, dy: 16 };
}

export function badgeCenter(team) {
  const c = cellCenter(team.x, team.y);
  const off = badgeOffset(team.id);
  return { x: c.x + off.dx, y: c.y + off.dy };
}

export function cellFromPoint(level, x, y) {
  const cx = Math.floor(x / CELL);
  const cy = Math.floor(y / CELL);
  if (cx < 0 || cy < 0 || cx >= level.cols || cy >= level.rows) return null;
  return { x: cx, y: cy };
}

function pointSegmentDistance(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy || 1;
  let t = ((px - ax) * dx + (py - ay) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  const cx = ax + t * dx;
  const cy = ay + t * dy;
  return Math.hypot(px - cx, py - cy);
}

// 命中优先级：小队徽记 > 设备 > 电缆边 > 格子。
export function pickAt(level, state, x, y) {
  for (const team of state.teams) {
    const b = badgeCenter(team);
    if (Math.hypot(x - b.x, y - b.y) <= BADGE_RADIUS + 3) {
      return { kind: 'team', teamId: team.id };
    }
  }
  for (const def of level.devices) {
    const c = cellCenter(def.x, def.y);
    if (Math.hypot(x - c.x, y - c.y) <= 26) {
      return { kind: 'device', deviceId: def.id, x: def.x, y: def.y };
    }
  }
  let best = null;
  let bestDist = 14;
  const consider = (a, b) => {
    const ca = cellCenter(a.x, a.y);
    const cb = cellCenter(b.x, b.y);
    const dist = pointSegmentDistance(x, y, ca.x, ca.y, cb.x, cb.y);
    if (dist < bestDist) {
      bestDist = dist;
      best = {
        kind: 'edge',
        a: { ...a },
        b: { ...b },
        key: edgeKey(a, b),
        exists: state.cables.has(edgeKey(a, b)),
      };
    }
  };
  for (let y = 0; y < level.rows; y += 1) {
    for (let x = 0; x < level.cols; x += 1) {
      if (x + 1 < level.cols) consider({ x, y }, { x: x + 1, y });
      if (y + 1 < level.rows) consider({ x, y }, { x, y: y + 1 });
    }
  }
  if (best) return best;
  const cell = cellFromPoint(level, x, y);
  if (cell) return { kind: 'cell', x: cell.x, y: cell.y };
  return null;
}

function drawTerrain(ctx, level, time) {
  for (let y = 0; y < level.rows; y += 1) {
    for (let x = 0; x < level.cols; x += 1) {
      const terrain = terrainAt(level, x, y);
      if (!terrain) continue;
      const px = x * CELL;
      const py = y * CELL;
      const checker = (x + y) % 2 === 0;
      ctx.fillStyle = checker ? terrain.fill : terrain.fillAlt;
      ctx.fillRect(px, py, CELL, CELL);

      switch (terrain.key) {
        case 'yard': {
          // 混凝土板缝与少量斑点。
          ctx.strokeStyle = 'rgba(255,255,255,0.045)';
          ctx.lineWidth = 1;
          ctx.strokeRect(px + 0.5, py + 0.5, CELL - 1, CELL - 1);
          ctx.fillStyle = 'rgba(0,0,0,0.10)';
          for (let i = 0; i < 3; i += 1) {
            const hx = px + 8 + hash01(x, y, i) * (CELL - 16);
            const hy = py + 8 + hash01(x, y, i + 9) * (CELL - 16);
            ctx.fillRect(hx, hy, 2, 2);
          }
          break;
        }
        case 'road': {
          ctx.strokeStyle = 'rgba(255,255,255,0.05)';
          ctx.strokeRect(px + 0.5, py + 0.5, CELL - 1, CELL - 1);
          // 道路中线短划（沿格子中心方向画横竖各一小段，形成路网暗示）。
          ctx.strokeStyle = 'rgba(230,210,140,0.28)';
          ctx.lineWidth = 2;
          ctx.setLineDash([7, 7]);
          ctx.beginPath();
          ctx.moveTo(px + 6, py + CELL / 2);
          ctx.lineTo(px + CELL - 6, py + CELL / 2);
          ctx.stroke();
          ctx.setLineDash([]);
          break;
        }
        case 'shrub': {
          for (let i = 0; i < 5; i += 1) {
            const bx = px + 12 + hash01(x, y, i) * (CELL - 24);
            const by = py + 12 + hash01(x, y, i + 20) * (CELL - 24);
            const r = 6 + hash01(x, y, i + 40) * 5;
            ctx.fillStyle = i % 2 ? '#3c6249' : '#35593f';
            ctx.beginPath();
            ctx.arc(bx, by, r, 0, Math.PI * 2);
            ctx.fill();
            ctx.fillStyle = 'rgba(180,230,190,0.12)';
            ctx.beginPath();
            ctx.arc(bx - r * 0.25, by - r * 0.3, r * 0.45, 0, Math.PI * 2);
            ctx.fill();
          }
          break;
        }
        case 'water': {
          // 波纹。
          ctx.strokeStyle = 'rgba(150,210,240,0.22)';
          ctx.lineWidth = 1.6;
          for (let row = 0; row < 3; row += 1) {
            const wy = py + 16 + row * 16;
            const phase = time / 700 + x * 0.7 + y * 0.4 + row;
            ctx.beginPath();
            for (let k = 0; k <= CELL; k += 6) {
              const wyy = wy + Math.sin(k / 9 + phase) * 2.2;
              if (k === 0) ctx.moveTo(px + k, wyy);
              else ctx.lineTo(px + k, wyy);
            }
            ctx.stroke();
          }
          break;
        }
        case 'wall': {
          // 建筑/围墙：砖纹与压顶。
          ctx.fillStyle = 'rgba(255,255,255,0.06)';
          ctx.fillRect(px, py, CELL, 7);
          ctx.strokeStyle = 'rgba(0,0,0,0.35)';
          ctx.lineWidth = 1;
          for (let row = 1; row < 4; row += 1) {
            const ly = py + row * 16;
            ctx.beginPath();
            ctx.moveTo(px, ly);
            ctx.lineTo(px + CELL, ly);
            ctx.stroke();
            const offset = row % 2 ? 16 : 0;
            for (let bx = offset; bx < CELL; bx += 32) {
              ctx.beginPath();
              ctx.moveTo(px + bx, ly);
              ctx.lineTo(px + bx, ly + 16);
              ctx.stroke();
            }
          }
          break;
        }
        case 'bridge': {
          // 桥架木板 + 两侧钢梁。
          ctx.strokeStyle = 'rgba(0,0,0,0.3)';
          ctx.lineWidth = 1.5;
          for (let i = 1; i < 4; i += 1) {
            const ly = py + (i * CELL) / 4;
            ctx.beginPath();
            ctx.moveTo(px + 3, ly);
            ctx.lineTo(px + CELL - 3, ly);
            ctx.stroke();
          }
          ctx.fillStyle = '#8a7048';
          ctx.fillRect(px, py + 2, CELL, 4);
          ctx.fillRect(px, py + CELL - 6, CELL, 4);
          ctx.fillStyle = 'rgba(255,235,180,0.18)';
          ctx.fillRect(px, py + 3, CELL, 1.5);
          ctx.fillRect(px, py + CELL - 5, CELL, 1.5);
          break;
        }
        default:
          break;
      }
    }
  }
  // 网格线。
  ctx.strokeStyle = 'rgba(255,255,255,0.055)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let x = 0; x <= level.cols; x += 1) {
    ctx.moveTo(x * CELL + 0.5, 0);
    ctx.lineTo(x * CELL + 0.5, level.rows * CELL);
  }
  for (let y = 0; y <= level.rows; y += 1) {
    ctx.moveTo(0, y * CELL + 0.5);
    ctx.lineTo(level.cols * CELL, y * CELL + 0.5);
  }
  ctx.stroke();
}

function drawCables(ctx, level, state, poweredCells, hover) {
  const energized = poweredCells;
  for (const key of state.cables) {
    const [p, q] = key.split('|');
    const [x1, y1] = p.split(',').map(Number);
    const [x2, y2] = q.split(',').map(Number);
    const a = cellCenter(x1, y1);
    const b = cellCenter(x2, y2);
    const live = energized.has(`${x1},${y1}`) && energized.has(`${x2},${y2}`);
    const isHover = hover?.kind === 'edge' && hover.key === key;

    ctx.lineCap = 'round';
    // 外护套。
    ctx.strokeStyle = '#101820';
    ctx.lineWidth = 11;
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
    // 内芯。
    if (live) {
      ctx.save();
      ctx.shadowColor = '#ffc857';
      ctx.shadowBlur = 10;
      ctx.strokeStyle = '#ffd166';
      ctx.lineWidth = 4.5;
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
      ctx.restore();
      // 流动高光。
      const phase = (performance.now() / 500) % 1;
      const mx = a.x + (b.x - a.x) * phase;
      const my = a.y + (b.y - a.y) * phase;
      ctx.fillStyle = 'rgba(255,255,255,0.85)';
      ctx.beginPath();
      ctx.arc(mx, my, 2.2, 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.strokeStyle = '#74839a';
      ctx.lineWidth = 3.5;
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
    }
    if (isHover) {
      ctx.strokeStyle = 'rgba(255,255,255,0.5)';
      ctx.lineWidth = 14;
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
    }
  }
}

function deviceVisualState(def, rt, poweredCells) {
  return {
    powered: rt?.powered ?? false,
    enabled: rt?.enabled ?? true,
    closed: rt?.closed ?? false,
    progress: rt?.progress ?? 0,
    need: def.need ?? 1,
    t: performance.now(),
    inReach: poweredCells.has(`${def.x},${def.y}`),
  };
}

function drawDevicePlate(ctx, def, rt, state, poweredCells, selectedTeamId, time, level) {
  const c = cellCenter(def.x, def.y);
  const vs = deviceVisualState(def, rt, poweredCells);
  const occupiedBySelected = state.teams.some(
    (t) => t.id === selectedTeamId && t.x === def.x && t.y === def.y,
  );

  ctx.save();
  ctx.translate(c.x, c.y);

  // 底盘。
  let stroke = 'rgba(220,235,250,0.28)';
  let glow = null;
  if (def.kind === 'source') {
    stroke = '#4ade80';
    glow = 'rgba(74,222,128,0.55)';
  } else if (def.kind === 'switch') {
    stroke = rt?.closed ? '#4ade80' : '#f87171';
  } else if (def.kind === 'contactor') {
    stroke = rt?.closed ? '#ffd166' : 'rgba(220,235,250,0.28)';
    if (rt?.closed) glow = 'rgba(255,209,102,0.5)';
  } else if (def.loadType === 'checkpoint') {
    stroke = vs.powered ? '#7ff0b0' : 'rgba(220,235,250,0.3)';
    if (vs.powered) glow = 'rgba(127,240,176,0.45)';
  } else {
    const active = vs.powered && vs.enabled;
    stroke = active ? '#7fd4ff' : 'rgba(220,235,250,0.25)';
    if (active) glow = 'rgba(127,212,255,0.4)';
  }
  if (occupiedBySelected) {
    stroke = '#ffffff';
  }
  if (glow) {
    ctx.shadowColor = glow;
    ctx.shadowBlur = 14 + 3 * Math.sin(time / 300);
  }
  ctx.fillStyle = 'rgba(12,20,30,0.82)';
  roundRectPath(ctx, -24, -24, 48, 48, 11);
  ctx.fill();
  ctx.shadowBlur = 0;
  ctx.lineWidth = occupiedBySelected ? 2.6 : 1.8;
  ctx.strokeStyle = stroke;
  ctx.stroke();

  // 图标。
  ctx.save();
  ctx.translate(0, def.loadType === 'checkpoint' ? -3 : 0);
  switch (def.kind) {
    case 'source':
      drawBatteryIcon(ctx, time);
      break;
    case 'switch':
      drawSwitchIcon(ctx, { closed: rt?.closed ?? false });
      break;
    case 'contactor':
      drawContactorIcon(ctx, { closed: rt?.closed ?? false, powered: rt?.powered ?? false });
      break;
    case 'load':
      if (def.loadType === 'checkpoint') {
        drawCheckpointIcon(ctx, {
          progress: rt?.progress ?? 0,
          need: def.need ?? 2,
          powered: rt?.powered ?? false,
        });
      } else if (def.loadType === 'lamp') {
        drawLampIcon(ctx, { lit: (rt?.powered ?? false) && (rt?.enabled ?? true), t: time });
      } else if (def.loadType === 'pump') {
        drawPumpIcon(ctx, { powered: (rt?.powered ?? false) && (rt?.enabled ?? true), t: time });
      } else if (def.loadType === 'fan') {
        drawFanIcon(ctx, { powered: (rt?.powered ?? false) && (rt?.enabled ?? true), t: time });
      } else {
        drawMonitorIcon(ctx, { powered: (rt?.powered ?? false) && (rt?.enabled ?? true), t: time });
      }
      break;
    default:
      break;
  }
  ctx.restore();

  // 非必要负载被断开时的角标。
  if (def.kind === 'load' && def.essential === false && rt?.enabled === false) {
    ctx.fillStyle = '#f87171';
    ctx.beginPath();
    ctx.arc(17, -17, 8, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = '#1a0d0d';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(13.5, -20.5);
    ctx.lineTo(20.5, -13.5);
    ctx.stroke();
  }
  // 未通电负载的暗角提示（小圆点）。
  if (def.kind === 'load' && (rt?.powered ?? false) === false && def.loadType !== 'checkpoint') {
    ctx.fillStyle = 'rgba(148,163,184,0.9)';
    ctx.beginPath();
    ctx.arc(-17, -17, 4, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();

  // 设备短标签。默认在底板下方（底部已有 LABEL_GUTTER 容纳底行标签）；
  // A 队徽记位于格子右下，A 站在本格时会压住下方标签，此时改到底板上方。
  const aHere = state.teams.some((t) => t.id === 'A' && t.x === def.x && t.y === def.y);
  const labelY = aHere ? c.y - 29 : c.y + 29;
  ctx.font = '600 10px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const label = def.id;
  ctx.lineWidth = 3;
  ctx.strokeStyle = 'rgba(6,11,18,0.85)';
  ctx.strokeText(label, c.x, labelY);
  ctx.fillStyle = 'rgba(226,236,246,0.92)';
  ctx.fillText(label, c.x, labelY);
}

function drawHover(ctx, level, ui) {
  const hover = ui.hover;
  if (!hover) return;
  if (hover.kind === 'cell') {
    ctx.strokeStyle = 'rgba(255,255,255,0.55)';
    ctx.lineWidth = 2;
    roundRectPath(ctx, hover.x * CELL + 2, hover.y * CELL + 2, CELL - 4, CELL - 4, 8);
    ctx.stroke();
  } else if (hover.kind === 'device') {
    const c = cellCenter(hover.x, hover.y);
    ctx.strokeStyle = 'rgba(255,255,255,0.7)';
    ctx.lineWidth = 2;
    roundRectPath(ctx, c.x - 27, c.y - 27, 54, 54, 13);
    ctx.stroke();
  } else if (hover.kind === 'edge') {
    // 空线段的悬停高亮（已有电缆的高亮在 drawCables 中绘制）。
    if (!hover.exists) {
      const a = cellCenter(hover.a.x, hover.a.y);
      const b = cellCenter(hover.b.x, hover.b.y);
      ctx.lineCap = 'round';
      ctx.strokeStyle = 'rgba(255,200,87,0.28)';
      ctx.lineWidth = 16;
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
      ctx.strokeStyle = 'rgba(255,255,255,0.5)';
      ctx.lineWidth = 2;
      ctx.setLineDash([6, 6]);
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
      ctx.setLineDash([]);
    }
  } else if (hover.kind === 'team') {
    // 选中态由徽记自身环表达。
  }
}

function drawTeams(ctx, state, ui, time) {
  for (const team of state.teams) {
    const b = badgeCenter(team);
    ctx.save();
    ctx.translate(b.x, b.y);
    const selected = team.id === ui.selectedTeamId;
    if (selected) {
      ctx.strokeStyle = 'rgba(255,255,255,0.9)';
      ctx.lineWidth = 2;
      const r = BADGE_RADIUS + 4 + Math.sin(time / 220) * 1.5;
      ctx.beginPath();
      ctx.arc(0, 0, r, 0, Math.PI * 2);
      ctx.stroke();
    }
    drawHelmetBadge(ctx, team, selected, time);
    ctx.restore();
    // 小队字母角标。
    ctx.font = '700 9px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#0b1220';
    ctx.beginPath();
    ctx.arc(b.x + 11, b.y - 11, 7, 0, Math.PI * 2);
    ctx.fillStyle = team.color;
    ctx.fill();
    ctx.strokeStyle = 'rgba(8,14,22,0.9)';
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.fillStyle = '#0b1220';
    ctx.fillText(team.id, b.x + 11, b.y - 10.5);
  }
}

export function renderBoard(ctx, level, state, ui, time = performance.now()) {
  const { width, height } = boardSize(level);
  ctx.clearRect(0, 0, width, height);
  // 底板。
  ctx.fillStyle = '#0c1520';
  ctx.fillRect(0, 0, width, height);

  drawTerrain(ctx, level, time);

  const poweredCells = new Set(state.lastReport?.poweredCells ?? []);
  drawCables(ctx, level, state, poweredCells, ui.hover);

  for (const def of level.devices) {
    drawDevicePlate(ctx, def, state.devices[def.id], state, poweredCells, ui.selectedTeamId, time, level);
  }

  drawHover(ctx, level, ui);
  drawTeams(ctx, state, ui, time);

  // 网格区域外框（底部沟槽不框入）。
  const grid = gridSize(level);
  ctx.strokeStyle = 'rgba(120,150,180,0.35)';
  ctx.lineWidth = 2;
  ctx.strokeRect(1, 1, grid.width - 2, grid.height - 2);
}
