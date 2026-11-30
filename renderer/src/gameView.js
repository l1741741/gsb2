import { group, line, rectangle } from './scene.js';

export const PALETTE = Object.freeze({
  backdrop: '#0d1b24',
  floor: '#132c3a',
  floorAlt: '#163343',
  grid: '#224453',
  pillar: '#20313b',
  pillarTop: '#2b414e',
  pad: '#133f39',
  padEdge: '#4cc9c0',
  wall: '#d7e6ec',
  active: '#f4f8fa',
  robotA: '#f2b23e',
  robotB: '#4cc9c0',
  cableA: '#f2b23e',
  cableB: '#4cc9c0',
  terminalA: '#f2b23e',
  terminalB: '#4cc9c0',
  loose: '#8fa4ae',
});

export function boardLayout(level, width, height, padding = 56) {
  const cell = Math.floor(Math.min((width - padding * 2) / level.width, (height - padding * 2) / level.height));
  const boardWidth = cell * level.width;
  const boardHeight = cell * level.height;
  return {
    cell,
    originX: Math.floor((width - boardWidth) / 2),
    originY: Math.floor((height - boardHeight) / 2),
    boardWidth,
    boardHeight,
  };
}

export function cellCenter(layout, point) {
  return {
    x: layout.originX + point.x * layout.cell + layout.cell / 2,
    y: layout.originY + point.y * layout.cell + layout.cell / 2,
  };
}

function keyOf(point) {
  return `${point.x},${point.y}`;
}

/**
 * Build the drawable scene for one game state. The scene contains only
 * rectangles and line segments, and is a pure function of the level plus the
 * state description, so the same state always draws the same frame.
 */
export function buildGameScene(level, description, { width = 960, height = 600 } = {}) {
  const layout = boardLayout(level, width, height);
  const { cell } = layout;
  const cells = [];

  const pillars = new Set((level.blocked ?? []).map(keyOf));

  for (let y = 0; y < level.height; y += 1) {
    for (let x = 0; x < level.width; x += 1) {
      const key = `${x},${y}`;
      const base = (x + y) % 2 === 0 ? PALETTE.floor : PALETTE.floorAlt;
      cells.push(rectangle({
        x: layout.originX + x * cell,
        y: layout.originY + y * cell,
        width: cell,
        height: cell,
        fill: pillars.has(key) ? PALETTE.pillar : base,
        stroke: PALETTE.grid,
        lineWidth: 1,
        zIndex: 1,
      }));
      if (pillars.has(key)) {
        cells.push(rectangle({
          x: layout.originX + x * cell + cell * 0.22,
          y: layout.originY + y * cell + cell * 0.22,
          width: cell * 0.56,
          height: cell * 0.56,
          fill: PALETTE.pillarTop,
          stroke: '#3a5664',
          lineWidth: 2,
          zIndex: 2,
        }));
      }
    }
  }

  const markers = [];
  for (const pad of level.releasePoints) {
    const center = cellCenter(layout, pad);
    const size = cell * 0.42;
    markers.push(rectangle({
      x: center.x - size / 2,
      y: center.y - size / 2,
      width: size,
      height: size,
      fill: PALETTE.pad,
      stroke: PALETTE.padEdge,
      lineWidth: 2,
      zIndex: 3,
    }));
  }

  const terminals = [];
  for (const [index, terminal] of level.terminals.entries()) {
    const robot = index === 0 ? 'A' : 'B';
    const center = cellCenter(layout, terminal);
    const stroke = robot === 'A' ? PALETTE.terminalA : PALETTE.terminalB;
    const outer = cell * 0.52;
    const inner = cell * 0.22;
    terminals.push(rectangle({
      x: center.x - outer / 2,
      y: center.y - outer / 2,
      width: outer,
      height: outer,
      fill: null,
      stroke,
      lineWidth: 4,
      zIndex: 7,
    }));
    terminals.push(rectangle({
      x: center.x - inner / 2,
      y: center.y - inner / 2,
      width: inner,
      height: inner,
      fill: stroke,
      stroke: null,
      zIndex: 7,
    }));
  }

  const walls = [];
  for (const wall of level.walls ?? []) {
    let points;
    if (wall.axis === 'h') {
      points = [
        { x: layout.originX + wall.x * cell, y: layout.originY + (wall.y + 1) * cell },
        { x: layout.originX + (wall.x + 1) * cell, y: layout.originY + (wall.y + 1) * cell },
      ];
    } else {
      points = [
        { x: layout.originX + (wall.x + 1) * cell, y: layout.originY + wall.y * cell },
        { x: layout.originX + (wall.x + 1) * cell, y: layout.originY + (wall.y + 1) * cell },
      ];
    }
    walls.push(line({ points, stroke: PALETTE.wall, lineWidth: Math.max(4, cell * 0.12), lineCap: 'butt', zIndex: 6 }));
  }

  const cables = [];
  for (const robot of ['A', 'B']) {
    const trail = description.trails[robot];
    const stroke = robot === 'A' ? PALETTE.cableA : PALETTE.cableB;
    const anchor = description.anchors[robot];
    if (description.linked[robot] && anchor) {
      const anchorCenter = cellCenter(layout, anchor);
      const size = cell * 0.2;
      cables.push(rectangle({
        x: anchorCenter.x - size / 2,
        y: anchorCenter.y - size / 2,
        width: size,
        height: size,
        fill: stroke,
        stroke: '#08161d',
        lineWidth: 1,
        zIndex: 8,
      }));
    }
    if (trail.length < 2) continue;
    const points = trail.map((point) => cellCenter(layout, point));
    cables.push(line({
      points,
      stroke,
      lineWidth: Math.max(3, cell * 0.1),
      lineCap: 'butt',
      lineJoin: 'miter',
      zIndex: 8,
    }));
    // Corner nubs mark every bend in the routed line.
    for (let index = 1; index < points.length - 1; index += 1) {
      const nub = Math.max(4, cell * 0.11);
      cables.push(rectangle({
        x: points[index].x - nub / 2,
        y: points[index].y - nub / 2,
        width: nub,
        height: nub,
        fill: stroke,
        stroke: '#08161d',
        lineWidth: 1,
        zIndex: 9,
      }));
    }
  }

  const robots = [];
  for (const robot of ['A', 'B']) {
    const center = cellCenter(layout, description.positions[robot]);
    const fill = robot === 'A' ? PALETTE.robotA : PALETTE.robotB;
    const active = description.active === robot;
    if (active) {
      const ring = cell * 0.66;
      robots.push(rectangle({
        x: center.x - ring / 2,
        y: center.y - ring / 2,
        width: ring,
        height: ring,
        fill: null,
        stroke: PALETTE.active,
        lineWidth: 3,
        zIndex: 10,
      }));
    }
    const body = cell * 0.5;
    robots.push(rectangle({
      x: center.x - body / 2,
      y: center.y - body / 2,
      width: body,
      height: body,
      fill,
      stroke: '#08161d',
      lineWidth: 2,
      zIndex: 11,
    }));
    const tick = cell * 0.1;
    robots.push(rectangle({
      x: center.x - tick / 2,
      y: center.y - tick / 2,
      width: tick,
      height: tick,
      fill: '#08161d',
      stroke: null,
      zIndex: 12,
    }));
  }

  return group({
    children: [
      rectangle({ width, height, fill: PALETTE.backdrop, stroke: null, zIndex: 0 }),
      group({ children: [...cells, ...markers, ...walls, ...terminals, ...cables, ...robots] }),
    ],
  });
}

/** Human-readable route, used by the HUD and tests. */
export function routeText(description, robot) {
  const trail = description.trails[robot];
  if (!trail.length) return '未连接';
  return trail.map((point) => `${point.x},${point.y}`).join(' → ');
}
