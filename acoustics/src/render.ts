/**
 * 简化平面预览：终端 ASCII 平面图 + 坐标/门洞表。
 * 只表达拓扑与相对位置，不做真实几何。
 */
import type { Scene } from './types.js';
import { doorOpenAt } from './scene.js';

function roomLabel(scene: Scene, id: string): string {
  const room = scene.rooms.find((r) => r.id === id);
  return room === undefined ? id : `${room.id}(${room.label})`;
}

/** 坐标与门洞数据表。 */
export function renderTables(scene: Scene, at?: number): string {
  const lines: string[] = [];
  lines.push(`场景: ${scene.name}`);
  lines.push('');
  lines.push('房间坐标:');
  for (const room of scene.rooms) {
    lines.push(`  ${room.id.padEnd(6)} ${room.label.padEnd(8)} (x=${room.pos.x}, y=${room.pos.y})`);
  }
  lines.push('');
  lines.push('门洞/通道 (衰减 low/high, 用时 delay):');
  for (const edge of scene.edges) {
    const direction =
      edge.oneWay === undefined
        ? `${edge.a} <-> ${edge.b}`
        : `${edge.oneWay.from} ->  ${edge.oneWay.to}`;
    const state = at === undefined ? '' : `  门在 t=${at} 时: ${doorOpenAt(edge, at) ? '开' : '关'}`;
    const events = (edge.events ?? [])
      .map((ev) => `t=${ev.t} ${ev.open ? '开' : '关'}${ev.note === undefined ? '' : `(${ev.note})`}`)
      .join('; ');
    lines.push(
      `  ${edge.id.padEnd(6)} ${direction.padEnd(12)} 衰减 ${edge.attenuation.low}/${edge.attenuation.high}` +
        `  用时 ${String(edge.delay).padStart(4)}ms${state}${events.length > 0 ? `  事件: ${events}` : ''}`,
    );
  }
  lines.push('');
  lines.push('监听员:');
  for (const listener of scene.listeners) {
    const track = listener.timeline
      .map((entry) => `t=${entry.t}@${entry.room}`)
      .join(' -> ');
    lines.push(
      `  ${listener.id.padEnd(6)} ${listener.label.padEnd(10)} 听阈 low=${listener.thresholds.low} high=${listener.thresholds.high}`,
    );
    lines.push(`         轨迹: ${track}`);
  }
  lines.push('');
  lines.push('声音:');
  for (const sound of scene.sounds) {
    lines.push(
      `  ${sound.id.padEnd(6)} ${sound.label.padEnd(10)} t=${sound.t} @${sound.room}` +
        ` 响度 low=${sound.level.low} high=${sound.level.high} 回声窗=${sound.echoWindow}ms`,
    );
  }
  return lines.join('\n');
}

/** ASCII 平面示意图（网格单元 4 列 x 2 行）。 */
export function renderPlan(scene: Scene): string {
  if (scene.rooms.length === 0) return '(空场景)';
  const maxX = Math.max(...scene.rooms.map((r) => r.pos.x));
  const maxY = Math.max(...scene.rooms.map((r) => r.pos.y));
  const cellW = 9;
  const cellH = 3;
  const cols = maxX + 1;
  const rows = maxY + 1;
  const width = cols * cellW + 1;
  const height = rows * cellH + 1;
  const grid: string[][] = Array.from({ length: height }, () =>
    Array.from({ length: width }, () => ' '),
  );

  // 画边（Bresenham），单向边用 > / v / < / ^ 表示方向
  for (const edge of scene.edges) {
    const a = scene.rooms.find((r) => r.id === edge.a);
    const b = scene.rooms.find((r) => r.id === edge.b);
    if (a === undefined || b === undefined) continue;
    const x0 = a.pos.x * cellW + Math.floor(cellW / 2);
    const y0 = a.pos.y * cellH + Math.floor(cellH / 2);
    const x1 = b.pos.x * cellW + Math.floor(cellW / 2);
    const y1 = b.pos.y * cellH + Math.floor(cellH / 2);
    drawLine(grid, x0, y0, x1, y1, edge.id);
    if (edge.oneWay !== undefined) {
      const from = edge.oneWay.from === a.id ? a : b;
      const to = edge.oneWay.to === b.id ? b : a;
      const fx = from.pos.x * cellW + Math.floor(cellW / 2);
      const fy = from.pos.y * cellH + Math.floor(cellH / 2);
      const tx = to.pos.x * cellW + Math.floor(cellW / 2);
      const ty = to.pos.y * cellH + Math.floor(cellH / 2);
      const midX = Math.round((fx + tx) / 2);
      const midY = Math.round((fy + ty) / 2);
      const row = grid[midY];
      if (row !== undefined) {
        row[midX] =
          tx > fx ? '>' : tx < fx ? '<' : ty > fy ? 'v' : '^';
      }
    }
  }

  // 画房间节点，覆盖在边之上
  for (const room of scene.rooms) {
    const cx = room.pos.x * cellW + Math.floor(cellW / 2);
    const cy = room.pos.y * cellH + Math.floor(cellH / 2);
    const tag = `[${room.id}]`;
    const startX = cx - Math.floor(tag.length / 2);
    const row = grid[cy];
    if (row === undefined) continue;
    for (let i = 0; i < tag.length; i++) {
      const ch = tag[i];
      if (ch !== undefined) row[startX + i] = ch;
    }
  }

  const header = `平面示意 (每个网格 ${cellW}x${cellH}，[id] 为房间，--/| 为门洞，>v<^ 为单向)`;
  return [
    header,
    ...grid.map((row) => row.join('').replace(/\s+$/g, '')),
    '',
    '图例: 双向门 a<->b；单向门 from->to；门事件与衰减见上表。',
  ].join('\n');
}

function drawLine(
  grid: string[][],
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  marker: string,
): void {
  const dx = Math.abs(x1 - x0);
  const dy = Math.abs(y1 - y0);
  const sx = x0 < x1 ? 1 : -1;
  const sy = y0 < y1 ? 1 : -1;
  let err = dx - dy;
  let x = x0;
  let y = y0;
  // 门 id 标在中点，便于平面图与数据表对照
  const midT = Math.floor((Math.max(dx, dy) + 1) / 2);
  let steps = 0;
  for (;;) {
    const row = grid[y];
    if (row !== undefined && (row[x] === ' ' || steps === midT)) {
      row[x] = steps === midT ? marker[0] ?? '·' : x === x1 && y === y1 ? '+' : dx >= dy ? '-' : '|';
    }
    if (x === x1 && y === y1) break;
    const e2 = 2 * err;
    if (e2 > -dy) {
      err -= dy;
      x += sx;
    }
    if (e2 < dx) {
      err += dx;
      y += sy;
    }
    steps++;
    if (steps > 10_000) break;
  }
}

/** 完整平面预览。 */
export function renderPlanView(scene: Scene, at?: number): string {
  return [renderPlan(scene), '', renderTables(scene, at)].join('\n');
}
