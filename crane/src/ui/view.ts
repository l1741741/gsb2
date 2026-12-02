import { boxColumns } from '../engine/geometry.js';
import type {
  BoxState,
  CheckResult,
  CraneState,
  GameState,
  LevelSpec,
} from '../engine/types.js';

/**
 * Pure Canvas 2D presentation. The view holds no game state and runs no
 * animation loop: render() is called once per state change. Every frame is a
 * deterministic function of (level, state, preview).
 */

export const COLORS = {
  background: '#10151d',
  rail: '#2a3444',
  railEdge: '#46566c',
  gap: '#161d28',
  pit: '#05070b',
  pitHatch: '#3d2630',
  gate: '#d64545',
  goal: '#46d18a',
  box1: '#e0b357',
  box1Edge: '#8a6a26',
  box2: '#7fb2e5',
  box2Edge: '#2f5d8f',
  craneA: '#5aa2ff',
  craneB: '#ff9f5a',
  hook: '#e8edf5',
  text: '#e8edf5',
  ghostOk: '#57e08f',
  ghostBad: '#ff6b6b',
} as const;

export interface GhostMark {
  kind: 'crane' | 'box';
  col: number;
  rail?: 0 | 1;
  level: number;
  size?: 1 | 2;
  top?: number;
  label?: string;
}

export interface Preview {
  result: CheckResult;
  marks: GhostMark[];
}

export interface Layout {
  padX: number;
  topY: number;
  cell: number;
  rail0Y: number;
  gapY: number;
  rail1Y: number;
  railHeight: number;
  gapHeight: number;
  boardWidth: number;
}

export function computeLayout(level: LevelSpec, canvasWidth: number): Layout {
  const padX = 36;
  const cell = Math.floor((canvasWidth - padX * 2) / level.width);
  const railHeight = 46;
  const gapHeight = 64;
  const topY = 84;
  return {
    padX,
    topY,
    cell,
    rail0Y: topY,
    gapY: topY + railHeight,
    rail1Y: topY + railHeight + gapHeight,
    railHeight,
    gapHeight,
    boardWidth: cell * level.width,
  };
}

export function render(
  ctx: CanvasRenderingContext2D,
  canvasWidth: number,
  canvasHeight: number,
  level: LevelSpec,
  state: GameState,
  preview?: Preview,
): void {
  const layout = computeLayout(level, canvasWidth);
  ctx.clearRect(0, 0, canvasWidth, canvasHeight);
  ctx.fillStyle = COLORS.background;
  ctx.fillRect(0, 0, canvasWidth, canvasHeight);

  drawHeader(ctx, canvasWidth, level, state);
  drawRails(ctx, layout, level);
  drawPitsAndGates(ctx, layout, level);
  drawGoals(ctx, layout, level, state);
  drawBoxes(ctx, layout, state);
  drawCranes(ctx, layout, state);
  if (preview) drawGhosts(ctx, layout, preview);
  drawPreviewBanner(ctx, canvasWidth, canvasHeight, preview);
}

function drawHeader(
  ctx: CanvasRenderingContext2D,
  width: number,
  level: LevelSpec,
  state: GameState,
): void {
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'left';
  ctx.fillStyle = COLORS.text;
  ctx.font = '600 18px ui-sans-serif, system-ui, sans-serif';
  ctx.fillText(level.name, 24, 34);
  ctx.font = '13px ui-sans-serif, system-ui, sans-serif';
  ctx.fillStyle = '#9fb0c6';
  ctx.fillText(level.brief, 24, 56);
  ctx.textAlign = 'right';
  ctx.fillStyle = COLORS.text;
  ctx.fillText(`回合 ${state.turn}　状态：${state.status === 'solved' ? '已完成' : '进行中'}`, width - 24, 34);
}

function drawRails(ctx: CanvasRenderingContext2D, layout: Layout, level: LevelSpec): void {
  for (const y of [layout.rail0Y, layout.rail1Y]) {
    ctx.fillStyle = COLORS.rail;
    ctx.fillRect(layout.padX, y, layout.boardWidth, layout.railHeight);
    ctx.strokeStyle = COLORS.railEdge;
    ctx.lineWidth = 1;
    for (let c = 0; c <= level.width; c += 1) {
      const x = layout.padX + c * layout.cell;
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(x, y + layout.railHeight);
      ctx.stroke();
    }
    ctx.strokeRect(layout.padX, y, layout.boardWidth, layout.railHeight);
  }
  ctx.fillStyle = COLORS.gap;
  ctx.fillRect(layout.padX, layout.gapY, layout.boardWidth, layout.gapHeight);
  ctx.fillStyle = '#7d8da3';
  ctx.font = '12px ui-sans-serif, system-ui, sans-serif';
  ctx.textAlign = 'center';
  for (let c = 0; c < level.width; c += 1) {
    ctx.fillText(String(c), layout.padX + (c + 0.5) * layout.cell, layout.gapY + layout.gapHeight - 6);
  }
}

function drawPitsAndGates(ctx: CanvasRenderingContext2D, layout: Layout, level: LevelSpec): void {
  for (const col of level.pits) {
    const x = layout.padX + col * layout.cell;
    ctx.fillStyle = COLORS.pit;
    ctx.fillRect(x, layout.rail0Y, layout.cell, layout.railHeight + layout.gapHeight + layout.railHeight);
    ctx.strokeStyle = COLORS.pitHatch;
    ctx.lineWidth = 2;
    for (let s = -layout.railHeight; s < layout.cell + layout.gapHeight; s += 10) {
      ctx.beginPath();
      ctx.moveTo(x + s, layout.rail0Y);
      ctx.lineTo(x + s + layout.railHeight, layout.rail0Y + layout.railHeight);
      ctx.stroke();
    }
    ctx.fillStyle = '#c98a96';
    ctx.font = '600 11px ui-sans-serif, system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('坑', x + layout.cell / 2, layout.gapY + layout.gapHeight / 2);
  }

  for (const rail of [0, 1] as const) {
    for (const col of level.gates[rail] ?? []) {
      const x = layout.padX + col * layout.cell;
      const y = rail === 0 ? layout.rail0Y : layout.rail1Y;
      ctx.fillStyle = COLORS.gate;
      ctx.fillRect(x + 3, y + 4, layout.cell - 6, layout.railHeight - 8);
      ctx.strokeStyle = '#ffd1d1';
      ctx.lineWidth = 2;
      for (let s = 0; s < layout.railHeight; s += 8) {
        ctx.beginPath();
        ctx.moveTo(x + 3, y + 4 + s);
        ctx.lineTo(x + layout.cell - 3, y + 4 + s);
        ctx.stroke();
      }
      ctx.fillStyle = '#fff';
      ctx.font = '600 11px ui-sans-serif, system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('门', x + layout.cell / 2, y + layout.railHeight / 2 + 4);
    }
  }
}

function drawGoals(
  ctx: CanvasRenderingContext2D,
  layout: Layout,
  level: LevelSpec,
  state: GameState,
): void {
  for (const goal of level.goals) {
    const box = state.boxes[goal.boxId];
    const size = box?.size ?? 1;
    const x = layout.padX + goal.col * layout.cell;
    const y = layout.rail0Y;
    const h = layout.railHeight * 2 + layout.gapHeight;
    ctx.strokeStyle = COLORS.goal;
    ctx.lineWidth = 3;
    ctx.setLineDash([8, 6]);
    ctx.strokeRect(x + 4, y + 4, layout.cell * size - 8, h - 8);
    ctx.setLineDash([]);
    ctx.fillStyle = COLORS.goal;
    ctx.font = '600 12px ui-sans-serif, system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(`目标:${goal.boxId}`, x + 8, y - 8);
  }
}

function boxRect(layout: Layout, box: BoxState): { x: number; y: number; w: number; h: number } {
  return {
    x: layout.padX + box.col * layout.cell,
    y: layout.gapY + 8,
    w: layout.cell * box.size,
    h: layout.gapHeight - 16,
  };
}

function drawBoxes(ctx: CanvasRenderingContext2D, layout: Layout, state: GameState): void {
  for (const box of Object.values(state.boxes)) {
    const rect = boxRect(layout, box);
    const held = box.heldBy.length > 0;
    ctx.fillStyle = box.size === 1 ? COLORS.box1 : COLORS.box2;
    ctx.globalAlpha = held ? 0.92 : 1;
    roundRect(ctx, rect.x + 4, rect.y, rect.w - 8, rect.h, 8);
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.strokeStyle = box.size === 1 ? COLORS.box1Edge : COLORS.box2Edge;
    ctx.lineWidth = 2;
    roundRect(ctx, rect.x + 4, rect.y, rect.w - 8, rect.h, 8);
    ctx.stroke();

    ctx.fillStyle = '#1d2430';
    ctx.font = '600 13px ui-sans-serif, system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(
      `${box.id} · 高${box.size} · L${box.top}${held ? ' · 悬吊' : ''}`,
      rect.x + rect.w / 2,
      rect.y + rect.h / 2 + 4,
    );
  }
}

function drawCranes(ctx: CanvasRenderingContext2D, layout: Layout, state: GameState): void {
  for (const crane of Object.values(state.cranes)) {
    const center = craneCenter(layout, crane);
    const color = crane.id === 'A' ? COLORS.craneA : COLORS.craneB;
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(center.x, center.y, 15, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = '#0e131b';
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.fillStyle = '#0e131b';
    ctx.font = '700 14px ui-sans-serif, system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(crane.id, center.x, center.y + 5);

    // Hook level pips.
    const level = levelForDisplay(crane, state);
    ctx.font = '11px ui-sans-serif, system-ui, sans-serif';
    ctx.fillStyle = COLORS.hook;
    ctx.fillText(`吊钩 L${level}`, center.x, center.y + 32);
  }
}

function levelForDisplay(crane: CraneState, state: GameState): number {
  if (!crane.carrying) return crane.level;
  const box = state.boxes[crane.carrying];
  return box ? box.top : crane.level;
}

function craneCenter(layout: Layout, crane: CraneState): { x: number; y: number } {
  return {
    x: layout.padX + (crane.col + 0.5) * layout.cell,
    y: crane.rail === 0 ? layout.rail0Y + layout.railHeight / 2 : layout.rail1Y + layout.railHeight / 2,
  };
}

function drawGhosts(ctx: CanvasRenderingContext2D, layout: Layout, preview: Preview): void {
  const color = preview.result.ok ? COLORS.ghostOk : COLORS.ghostBad;
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = 2;
  ctx.setLineDash([6, 5]);

  for (const mark of preview.marks) {
    if (mark.kind === 'box') {
      const x = layout.padX + mark.col * layout.cell;
      const y = layout.gapY + 8;
      const w = layout.cell * (mark.size ?? 1);
      ctx.strokeRect(x + 4, y, w - 8, layout.gapHeight - 16);
      ctx.font = '600 11px ui-sans-serif, system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(mark.label ?? `预览 L${mark.top ?? 0}`, x + w / 2, y - 4);
    } else {
      const railY = mark.rail === 0 ? layout.rail0Y : layout.rail1Y;
      const x = layout.padX + (mark.col + 0.5) * layout.cell;
      const y = railY + layout.railHeight / 2;
      ctx.beginPath();
      ctx.arc(x, y, 15, 0, Math.PI * 2);
      ctx.stroke();
      ctx.font = '600 11px ui-sans-serif, system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(mark.label ?? `L${mark.level}`, x, y - 22);
    }
  }
  ctx.setLineDash([]);
}

function drawPreviewBanner(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  preview?: Preview,
): void {
  if (!preview) return;
  const { result } = preview;
  ctx.font = '600 14px ui-sans-serif, system-ui, sans-serif';
  ctx.textAlign = 'center';
  if (result.ok) {
    ctx.fillStyle = COLORS.ghostOk;
    ctx.fillText('预览：该指令合法，回车/双击可执行', width / 2, height - 16);
  } else {
    ctx.fillStyle = COLORS.ghostBad;
    ctx.fillText(
      `冲突：${result.reason ?? ''}${result.detail ? ` — ${result.detail}` : ''}`,
      width / 2,
      height - 16,
    );
  }
}

function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/** Test/demo helper: columns a box currently covers. */
export function columnsOf(box: BoxState): number[] {
  return boxColumns(box);
}
