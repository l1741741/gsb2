import { circle, group, polygon, rectangle, text } from '../../renderer/src/scene.js';
import { POLARITY, resolveField } from './engine.js';

export const CELL = 48;

const PART_PALETTE = ['#e8b23a', '#8b7cf6', '#45b8e0', '#e07045', '#5fce7a', '#e05fa0'];
const COLOR_ATTRACT = '#d9534f';
const COLOR_REPEL = '#3b82f6';

export function partColor(id) {
  const index = id.charCodeAt(0) - 65;
  return PART_PALETTE[index % PART_PALETTE.length];
}

function cellCenter(x, y) {
  return { cx: x * CELL + CELL / 2, cy: y * CELL + CELL / 2 };
}

/** 指向 (dx,dy) 的三角形箭头。 */
function arrowNode(cx, cy, dx, dy, color) {
  const tip = { x: cx + dx * 16, y: cy + dy * 16 };
  const base = { x: cx + dx * 1, y: cy + dy * 1 };
  const perp = { x: -dy * 7, y: dx * 7 };
  return polygon({
    points: [
      tip,
      { x: base.x + perp.x, y: base.y + perp.y },
      { x: base.x - perp.x, y: base.y - perp.y },
    ],
    fill: color,
    zIndex: 3,
  });
}

/**
 * 由游戏状态构建场景图。
 * preview = resolveField(state) 的结果：移动中的零件画绿色箭头，
 * 受阻的画红色箭头 + ✕，被多磁源拉扯的画 ✕。
 */
export function buildScene(state, preview = resolveField(state)) {
  const { level } = state;
  const children = [];

  // 地板
  for (let y = 0; y < level.height; y += 1) {
    for (let x = 0; x < level.width; x += 1) {
      if (level.walls.has(`${x},${y}`)) continue;
      children.push(rectangle({
        x: x * CELL, y: y * CELL, width: CELL, height: CELL,
        fill: (x + y) % 2 === 0 ? '#1d2733' : '#212c3a', zIndex: 0,
      }));
    }
  }

  // 目标格
  for (const [id, t] of level.targets) {
    const { cx, cy } = cellCenter(t.x, t.y);
    children.push(circle({
      x: cx, y: cy, radius: 14, stroke: partColor(id), lineWidth: 2, zIndex: 1,
    }));
    children.push(text({
      x: cx, y: cy, text: id, font: '12px sans-serif', fill: partColor(id),
      align: 'center', baseline: 'middle', zIndex: 1, opacity: 0.8,
    }));
  }

  // 墙
  for (const k of level.walls) {
    const [x, y] = k.split(',').map(Number);
    children.push(rectangle({
      x: x * CELL + 1, y: y * CELL + 1, width: CELL - 2, height: CELL - 2,
      fill: '#3a4a5f', stroke: '#4c5f7a', lineWidth: 1, zIndex: 1,
    }));
  }

  // 磁桩
  for (const pole of level.poles) {
    const { cx, cy } = cellCenter(pole.x, pole.y);
    const color = pole.polarity === POLARITY.attract ? COLOR_ATTRACT : COLOR_REPEL;
    children.push(circle({
      x: cx, y: cy, radius: 15, fill: '#2c3646', stroke: color, lineWidth: 3, zIndex: 2,
    }));
    children.push(text({
      x: cx, y: cy, text: pole.polarity === POLARITY.attract ? '吸' : '斥',
      font: 'bold 14px sans-serif', fill: color, align: 'center', baseline: 'middle', zIndex: 2,
    }));
  }

  // 受力预览：拟移动方向 + 受阻标记
  const blockedIds = new Map(preview.blocks.map((b) => [b.id, b.reason]));
  for (const part of state.parts) {
    const info = preview.analysis.get(part.id);
    const { cx, cy } = cellCenter(part.x, part.y);
    if (info.torn) {
      for (const f of info.forces) {
        children.push(arrowNode(cx, cy, f.dx, f.dy, '#f87171'));
      }
      children.push(text({
        x: cx + 14, y: cy - 14, text: '✕', font: 'bold 14px sans-serif',
        fill: '#f87171', align: 'center', baseline: 'middle', zIndex: 3,
      }));
    } else if (info.intent) {
      const dx = Math.sign(info.intent.x - part.x);
      const dy = Math.sign(info.intent.y - part.y);
      const blocked = blockedIds.has(part.id);
      children.push(arrowNode(cx, cy, dx, dy, blocked ? '#f87171' : '#4ade80'));
      if (blocked) {
        children.push(text({
          x: cx + 14, y: cy - 14, text: '✕', font: 'bold 14px sans-serif',
          fill: '#f87171', align: 'center', baseline: 'middle', zIndex: 3,
        }));
      }
    }
  }

  // 零件
  for (const part of state.parts) {
    const { cx, cy } = cellCenter(part.x, part.y);
    children.push(circle({
      x: cx, y: cy, radius: 15, fill: partColor(part.id),
      stroke: '#00000066', lineWidth: 2, zIndex: 4,
    }));
    children.push(text({
      x: cx, y: cy, text: part.id, font: 'bold 16px sans-serif', fill: '#1a2230',
      align: 'center', baseline: 'middle', zIndex: 4,
    }));
  }

  // 推车（颜色即当前极性）
  {
    const { cx, cy } = cellCenter(state.cart.x, state.cart.y);
    const color = state.polarity === POLARITY.attract ? COLOR_ATTRACT : COLOR_REPEL;
    children.push(rectangle({
      x: cx - 17, y: cy - 13, width: 34, height: 26, fill: color,
      stroke: '#ffffff55', lineWidth: 2, zIndex: 5,
    }));
    children.push(circle({ x: cx - 10, y: cy + 15, radius: 4, fill: '#10151d', zIndex: 5 }));
    children.push(circle({ x: cx + 10, y: cy + 15, radius: 4, fill: '#10151d', zIndex: 5 }));
    children.push(text({
      x: cx, y: cy, text: state.polarity === POLARITY.attract ? '吸' : '斥',
      font: 'bold 15px sans-serif', fill: '#ffffff', align: 'center', baseline: 'middle', zIndex: 5,
    }));
  }

  return group({ children });
}

export const VIEW = { CELL, COLOR_ATTRACT, COLOR_REPEL };
