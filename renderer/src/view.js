// 把引擎状态翻译成 Canvas 场景树：只用方格（rectangle）、圆点（circle）
// 与线段（polyline）表达，不依赖任何图片或外部资源。
import { circle, group, polyline, rectangle } from './scene.js';
import { cableLength } from './engine.js';

export const PALETTE = Object.freeze({
  background: '#132638',
  panel: '#173246',
  grid: '#23455c',
  wall: '#405462',
  wallTop: '#54707f',
  post: '#d9b36a',
  jack: '#7fd6c2',
  terminalA: '#f28b82',
  terminalB: '#8ab4f8',
  cable: '#ffd54f',
  cableDashed: '#8fa6b5',
  robotA: '#f28b82',
  robotB: '#8ab4f8',
  robotDark: '#10212c',
  activeRing: '#ffffff',
  linkDot: '#2e7d5b',
  offDot: '#8a4b45',
  text: '#e7eef4',
});

export const CELL = 64;
const PADDING = 24;

function cellCenter(cell) {
  return { x: PADDING + cell.x * CELL + CELL / 2, y: PADDING + cell.y * CELL + CELL / 2 };
}

function boardSize(level) {
  return {
    width: level.width * CELL + PADDING * 2,
    height: level.height * CELL + PADDING * 2,
  };
}

function gridLayer(level) {
  const size = boardSize(level);
  const children = [rectangle({ width: size.width, height: size.height, fill: PALETTE.panel })];
  for (let x = 0; x <= level.width; x += 1) {
    children.push(rectangle({
      x: PADDING + x * CELL - 1, y: PADDING,
      width: 2, height: level.height * CELL, fill: PALETTE.grid,
    }));
  }
  for (let y = 0; y <= level.height; y += 1) {
    children.push(rectangle({
      x: PADDING, y: PADDING + y * CELL - 1,
      width: level.width * CELL, height: 2, fill: PALETTE.grid,
    }));
  }
  return group({ zIndex: 0, children });
}

function wallLayer(level) {
  return group({ zIndex: 1, children: level.walls.map(([x, y]) => group({
    x: PADDING + x * CELL, y: PADDING + y * CELL,
    children: [
      rectangle({ width: CELL, height: CELL, fill: PALETTE.wall }),
      rectangle({ width: CELL, height: 8, fill: PALETTE.wallTop }),
    ],
  })) });
}

function markerLayer(level) {
  const children = [];
  for (const [x, y] of level.posts) {
    const center = cellCenter({ x, y });
    children.push(rectangle({
      x: center.x - 7, y: center.y - 7, width: 14, height: 14,
      fill: PALETTE.post, stroke: '#8a6a2f', lineWidth: 2,
    }));
  }
  for (const [x, y] of level.jacks) {
    const center = cellCenter({ x, y });
    children.push(circle({
      x: center.x, y: center.y, radius: 10,
      fill: PALETTE.panel, stroke: PALETTE.jack, lineWidth: 3,
    }));
  }
  const drawTerminal = (cell, color) => {
    const center = cellCenter({ x: cell[0], y: cell[1] });
    return group({ children: [
      rectangle({
        x: center.x - 18, y: center.y - 18, width: 36, height: 36,
        fill: PALETTE.panel, stroke: color, lineWidth: 3,
      }),
      circle({ x: center.x, y: center.y, radius: 6, fill: color }),
      rectangle({
        x: center.x - 5, y: center.y - 28, width: 10, height: 6, fill: color,
      }),
    ] });
  };
  children.push(drawTerminal(level.terminals.A, PALETTE.terminalA));
  children.push(drawTerminal(level.terminals.B, PALETTE.terminalB));
  return group({ zIndex: 2, children });
}

function cableLayer(level, state) {
  const points = state.cable.map(cellCenter);
  const continuous = state.linked.A && state.linked.B;
  const children = [
    polyline({
      points,
      stroke: continuous ? PALETTE.cable : PALETTE.cableDashed,
      lineWidth: 5,
    }),
  ];
  // 每个内部顶点画小圆点，转角柱上的折弯一眼可见。
  for (let i = 1; i < points.length - 1; i += 1) {
    children.push(circle({ x: points[i].x, y: points[i].y, radius: 4, fill: PALETTE.cable }));
  }
  if (state.freeEnd) {
    const anchor = cellCenter(state.freeEnd.cell);
    children.push(circle({
      x: anchor.x, y: anchor.y, radius: 7,
      fill: PALETTE.panel, stroke: PALETTE.cableDashed, lineWidth: 3,
    }));
  }
  return group({ zIndex: 3, children });
}

function robotNode(robot, state) {
  const center = cellCenter(state.positions[robot]);
  const color = robot === 'A' ? PALETTE.robotA : PALETTE.robotB;
  const isActive = state.active === robot && !state.won;
  const linked = state.linked[robot];
  return group({ x: center.x, y: center.y, zIndex: 4, children: [
    ...(isActive ? [circle({ radius: 24, fill: null, stroke: PALETTE.activeRing, lineWidth: 2 })] : []),
    circle({ radius: 19, fill: color, stroke: PALETTE.robotDark, lineWidth: 2 }),
    rectangle({ x: -11, y: -4, width: 7, height: 7, fill: PALETTE.robotDark }),
    rectangle({ x: 4, y: -4, width: 7, height: 7, fill: PALETTE.robotDark }),
    rectangle({ x: -7, y: 8, width: 14, height: 4, fill: PALETTE.robotDark }),
    circle({ x: 0, y: -24, radius: 5, fill: linked ? PALETTE.linkDot : PALETTE.offDot }),
  ] });
}

export function buildScene(level, state) {
  const size = boardSize(level);
  return {
    width: size.width,
    height: size.height,
    root: group({ children: [
      gridLayer(level),
      wallLayer(level),
      markerLayer(level),
      cableLayer(level, state),
      robotNode('A', state),
      robotNode('B', state),
    ] }),
  };
}

// HUD 文本数据（DOM 侧渲染，保持画布内只有方格与线段）。
export function describeStatus(level, state, lastError) {
  return {
    levelName: level.name,
    turn: state.turn,
    active: state.active,
    used: cableLength(state.cable),
    maxLength: level.maxLength,
    linkedA: state.linked.A,
    linkedB: state.linked.B,
    won: state.won,
    lastError: lastError ?? '',
  };
}
