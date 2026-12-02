// Translates a game state into a Canvas 2D drawing plus all player-facing
// annotations: the cart's current pole, each part's intended move direction,
// and the reason blocked parts did not move. The module only describes WHAT
// to draw; demo/main.js owns the canvas and input.

import { DIRS, key } from './model.js';
import { REASON_TEXT_ZH, REASONS, magneticIntents } from './rules.js';

export const TILE = 56;
const COLORS = Object.freeze({
  floor: '#1d2733',
  floorAlt: '#222d3b',
  wall: '#0d141d',
  wallEdge: '#33475c',
  grid: '#2b3a4b',
  marker: '#f2c14e',
  markerDone: '#58d68d',
  cartN: '#4aa3ff',
  cartS: '#ff6b6b',
  partN: '#9bd0ff',
  partS: '#ffb3b3',
  intent: '#ffe08a',
  blocked: '#ff7b72',
  text: '#e8eef5',
  muted: '#8fa3b8',
});

export function theme() {
  return { ...COLORS };
}

// Live preview: intents computed from the CURRENT state, before the player
// commits a turn. This is what the arrows on the board reflect.
export function preview(level, state) {
  const { intents } = magneticIntents(level, state);
  return intents;
}

export function cartStepPreview(level, state, dirName) {
  if (!dirName) return null;
  const dir = DIRS[dirName];
  const target = { x: state.cart.x + dir.x, y: state.cart.y + dir.y };
  // Reuse the rule's legality logic via a lightweight local check to avoid
  // a circular import; reasons mirror rules.cartBlockReason.
  if (level.walls.has(key(target.x, target.y)) || outOfBounds(level, target)) {
    return { legal: false, target, reason: REASONS.wall };
  }
  if (state.parts.some((p) => p.x === target.x && p.y === target.y)) {
    return { legal: false, target, reason: 'cart-part' };
  }
  return { legal: true, target, reason: null };
}

function outOfBounds(level, cell) {
  return cell.x < 0 || cell.y < 0 || cell.x >= level.width || cell.y >= level.height;
}

export function reasonText(code) {
  return REASON_TEXT_ZH[code] ?? (code === 'cart-part' ? REASON_TEXT_ZH['cart-part'] : code);
}

// Main draw routine. `options.lastReport` is the resolution report of the
// previous committed turn (for blocked-reason badges); `options.hoverDir`
// drives the cart step preview.
export function draw(ctx, level, state, options = {}) {
  const { width, height } = level;
  const canvasWidth = width * TILE;
  const canvasHeight = height * TILE;
  ctx.canvas.width = canvasWidth;
  ctx.canvas.height = canvasHeight;
  ctx.clearRect(0, 0, canvasWidth, canvasHeight);

  drawTiles(ctx, level, state);
  drawMarkers(ctx, level, state);
  drawIntents(ctx, level, state, options);
  drawParts(ctx, state, options);
  drawCart(ctx, state, options);
}

function drawTiles(ctx, level) {
  for (let y = 0; y < level.height; y += 1) {
    for (let x = 0; x < level.width; x += 1) {
      const px = x * TILE;
      const py = y * TILE;
      if (level.walls.has(key(x, y))) {
        ctx.fillStyle = COLORS.wall;
        ctx.fillRect(px, py, TILE, TILE);
        ctx.strokeStyle = COLORS.wallEdge;
        ctx.lineWidth = 2;
        ctx.strokeRect(px + 1, py + 1, TILE - 2, TILE - 2);
      } else {
        ctx.fillStyle = (x + y) % 2 === 0 ? COLORS.floor : COLORS.floorAlt;
        ctx.fillRect(px, py, TILE, TILE);
        ctx.strokeStyle = COLORS.grid;
        ctx.lineWidth = 1;
        ctx.strokeRect(px + 0.5, py + 0.5, TILE - 1, TILE - 1);
      }
    }
  }
}

function drawMarkers(ctx, level, state) {
  for (const marker of level.markers) {
    const cx = marker.x * TILE + TILE / 2;
    const cy = marker.y * TILE + TILE / 2;
    const done = state.parts.some(
      (p) => p.x === marker.x && p.y === marker.y &&
        (marker.requires === null || p.pole === marker.requires),
    );
    ctx.save();
    ctx.strokeStyle = done ? COLORS.markerDone : COLORS.marker;
    ctx.lineWidth = 3;
    ctx.setLineDash([7, 5]);
    ctx.beginPath();
    ctx.arc(cx, cy, TILE * 0.32, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = done ? COLORS.markerDone : COLORS.marker;
    ctx.font = 'bold 13px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(marker.requires ?? '*', cx, cy);
    ctx.restore();
  }
}

function drawIntents(ctx, level, state, options) {
  const intents = preview(level, state);
  const report = options.lastReport;
  const blockedById = new Map((report?.blocked ?? []).map((b) => [b.partId, b]));

  for (const part of state.parts) {
    const intent = intents.get(part.id);
    const blocked = blockedById.get(part.id);
    if (!intent?.dir) continue;
    const from = center(part.x, part.y);
    const to = center(intent.tx, intent.ty);
    const isBlocked = Boolean(blocked);
    drawArrow(ctx, from, to, isBlocked ? COLORS.blocked : COLORS.intent);
    if (isBlocked) {
      drawBadge(ctx, intent.tx, intent.ty, '✋', COLORS.blocked);
    }
  }
}

function drawArrow(ctx, from, to, color) {
  ctx.save();
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = 3;
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const len = Math.hypot(dx, dy);
  const ux = dx / len;
  const uy = dy / len;
  const start = { x: from.x + ux * TILE * 0.28, y: from.y + uy * TILE * 0.28 };
  const end = { x: to.x - ux * TILE * 0.28, y: to.y - uy * TILE * 0.28 };
  ctx.beginPath();
  ctx.moveTo(start.x, start.y);
  ctx.lineTo(end.x, end.y);
  ctx.stroke();
  // arrowhead
  const head = 8;
  ctx.beginPath();
  ctx.moveTo(end.x, end.y);
  ctx.lineTo(end.x - ux * head - uy * head * 0.6, end.y - uy * head + ux * head * 0.6);
  ctx.lineTo(end.x - ux * head + uy * head * 0.6, end.y - uy * head - ux * head * 0.6);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

function drawBadge(ctx, cellX, cellY, glyph, color) {
  ctx.save();
  ctx.fillStyle = color;
  ctx.font = '16px sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(glyph, cellX * TILE + TILE - 12, cellY * TILE + 12);
  ctx.restore();
}

function drawParts(ctx, state) {
  for (const part of state.parts) {
    const { x, y } = center(part.x, part.y);
    const fill = part.pole === 'N' ? COLORS.partN : COLORS.partS;
    ctx.save();
    ctx.translate(x, y);
    ctx.fillStyle = fill;
    roundRect(ctx, -TILE * 0.3, -TILE * 0.3, TILE * 0.6, TILE * 0.6, 8);
    ctx.fill();
    ctx.strokeStyle = '#0d141d';
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.fillStyle = '#0d141d';
    ctx.font = 'bold 20px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(part.pole, 0, 1);
    ctx.restore();
  }
}

function drawCart(ctx, state, options) {
  const { x, y } = center(state.cart.x, state.cart.y);
  const fill = state.cart.pole === 'N' ? COLORS.cartN : COLORS.cartS;
  ctx.save();
  ctx.translate(x, y);
  // cart body
  ctx.fillStyle = fill;
  roundRect(ctx, -TILE * 0.36, -TILE * 0.36, TILE * 0.72, TILE * 0.72, 10);
  ctx.fill();
  ctx.strokeStyle = '#e8eef5';
  ctx.lineWidth = 3;
  ctx.stroke();
  // wheels
  ctx.fillStyle = '#0d141d';
  for (const wx of [-0.22, 0.22]) {
    ctx.beginPath();
    ctx.arc(wx * TILE, TILE * 0.34, 4, 0, Math.PI * 2);
    ctx.fill();
  }
  // pole letter
  ctx.fillStyle = '#0d141d';
  ctx.font = 'bold 22px sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(state.cart.pole, 0, -2);
  ctx.restore();

  // Hover step preview on the target cell.
  const previewStep = options.cartPreview;
  if (previewStep) {
    const tx = previewStep.target.x * TILE;
    const ty = previewStep.target.y * TILE;
    ctx.save();
    ctx.strokeStyle = previewStep.legal ? COLORS.markerDone : COLORS.blocked;
    ctx.lineWidth = 3;
    ctx.setLineDash([6, 4]);
    ctx.strokeRect(tx + 4, ty + 4, TILE - 8, TILE - 8);
    ctx.restore();
  }
}

function center(cellX, cellY) {
  return { x: cellX * TILE + TILE / 2, y: cellY * TILE + TILE / 2 };
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}
