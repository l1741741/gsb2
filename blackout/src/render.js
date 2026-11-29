// 把引擎状态渲染为 renderer 场景图：仅方格、几何图标与文字，无任何外部资源。
// 本模块是纯函数，输入 state 输出场景节点，便于在浏览器与录制上下文里复用。

import { circle, group, polyline, rectangle, text } from '../../renderer/src/scene.js';
import { DEVICE, SOURCE, TILE, currentTileAt, key, parseEdge, tileAt } from './model.js';

export const CELL = 64;
export const HEADER = 88;
export const PAD = 12;

const COLORS = {
  bg: '#0e1726',
  floor: '#1d2c44',
  floorAlt: '#1f3049',
  wall: '#0a111c',
  wallStroke: '#2a3d5c',
  water: '#16324f',
  waterGlyph: '#3f7fb8',
  drained: '#27415c',
  grid: '#13203a',
  wire: '#5b6b86',
  wireLive: '#ffd257',
  fixed: '#8a93a8',
  squadA: '#4dd0e1',
  squadB: '#ff8a65',
  generator: '#9be7a3',
  battery: '#ffd257',
  checkpointOn: '#7CFC9A',
  checkpointOff: '#54657f',
  device: '#c7d3e8',
  relay: '#c79bff',
  pump: '#7fc8ff',
  light: '#ffe08a',
  text: '#e6eefc',
  dim: '#8aa0c0',
};

function cellCenter(x, y) {
  return { px: PAD + x * CELL + CELL / 2, py: HEADER + y * CELL + CELL / 2 };
}

function workingMap(state) {
  const map = new Map();
  for (const entry of state.report?.devices ?? []) {
    map.set(entry.id, entry);
  }
  return map;
}

function energizedEdgeSet(state) {
  // 重建每条通电边：边的任一端点属于通电分量即通电（边两端必在同一分量）。
  const liveCells = new Set();
  for (const component of state.report?.components ?? []) {
    if (component.energized) for (const cellKey of component.cells) liveCells.add(cellKey);
  }
  return liveCells;
}

function tileNode(state, x, y) {
  const { px, py } = cellCenter(x, y);
  // 统一用 tileAt/currentTileAt 做字符→类型归一化，兼容原始字符与排干后的类型常量。
  const original = tileAt(state.level, x, y);
  const current = currentTileAt(state.tiles, x, y);
  const children = [];
  let fill = (x + y) % 2 === 0 ? COLORS.floor : COLORS.floorAlt;

  if (original === TILE.WALL) {
    fill = COLORS.wall;
  } else if (original === TILE.WATER && current !== TILE.FLOOR) {
    fill = COLORS.water;
  } else if (original === TILE.WATER && current === TILE.FLOOR) {
    fill = COLORS.drained;
  }

  children.push(rectangle({
    x: px - CELL / 2, y: py - CELL / 2, width: CELL, height: CELL,
    fill, stroke: COLORS.grid, lineWidth: 1,
  }));

  if (original === TILE.WALL) {
    children.push(rectangle({
      x: px - CELL / 2 + 6, y: py - CELL / 2 + 6,
      width: CELL - 12, height: CELL - 12,
      fill: null, stroke: COLORS.wallStroke, lineWidth: 2,
    }));
  } else if (original === TILE.WATER && current !== TILE.FLOOR) {
    children.push(polyline({
      points: [
        { x: px - 16, y: py + 4 }, { x: px - 8, y: py - 4 },
        { x: px, y: py + 4 }, { x: px + 8, y: py - 4 }, { x: px + 16, y: py + 4 },
      ],
      stroke: COLORS.waterGlyph, lineWidth: 2,
    }));
  } else if (original === TILE.WATER) {
    children.push(text({ x: px, y: py, text: '排', font: '12px sans-serif', fill: COLORS.waterGlyph }));
  }
  return group({ children });
}

function wireNode(state, edge, fixed) {
  const { a, b } = parseEdge(edge);
  const start = cellCenter(a.x, a.y);
  const end = cellCenter(b.x, b.y);
  const live = energizedEdgeSet(state);
  const isLive = live.has(key(a.x, a.y)) && live.has(key(b.x, b.y));
  const stroke = fixed ? COLORS.fixed : (isLive ? COLORS.wireLive : COLORS.wire);
  return group({ children: [
    polyline({
      points: [{ x: start.px, y: start.py }, { x: end.px, y: end.py }],
      stroke, lineWidth: fixed ? 7 : 5, dash: fixed ? [9, 4] : null,
    }),
  ] });
}

function sourceNode(state, source) {
  const { px, py } = cellCenter(source.x, source.y);
  const live = source.kind === SOURCE.GENERATOR || (state.charges.get(source.id) ?? 0) > 0;
  const color = source.kind === SOURCE.GENERATOR ? COLORS.generator : COLORS.battery;
  const children = [
    circle({ x: px, y: py, radius: 21, fill: '#101d31', stroke: color, lineWidth: 3 }),
  ];
  if (source.kind === SOURCE.GENERATOR) {
    // 发电机：闪电符号用折线表示。
    children.push(polyline({
      points: [
        { x: px + 3, y: py - 13 }, { x: px - 6, y: py + 1 },
        { x: px, y: py + 1 }, { x: px - 3, y: py + 13 },
        { x: px + 7, y: py - 3 }, { x: px + 1, y: py - 3 },
      ],
      stroke: color, lineWidth: 2.5,
    }));
    children.push(text({ x: px, y: py + 27, text: '发电机', font: '11px sans-serif', fill: COLORS.dim }));
  } else {
    const charge = state.charges.get(source.id) ?? 0;
    children.push(rectangle({ x: px - 11, y: py - 7, width: 22, height: 14, fill: null, stroke: color, lineWidth: 2 }));
    children.push(rectangle({ x: px + 11, y: py - 3, width: 3, height: 6, fill: color }));
    children.push(text({ x: px, y: py + 24, text: `${Math.round(charge)}`, font: 'bold 13px sans-serif', fill: live ? color : COLORS.dim }));
  }
  return group({ children });
}

function deviceNode(state, device, status) {
  const { px, py } = cellCenter(device.x, device.y);
  const working = status?.working === true;
  const energized = status?.energized === true;
  const accent = device.kind === DEVICE.CHECKPOINT
    ? (working ? COLORS.checkpointOn : COLORS.checkpointOff)
    : device.kind === DEVICE.RELAY ? COLORS.relay
      : device.kind === DEVICE.PUMP ? COLORS.pump
        : COLORS.light;
  const children = [
    circle({ x: px, y: py, radius: 20, fill: '#101d31', stroke: accent, lineWidth: working ? 3.5 : 2 }),
  ];

  if (device.kind === DEVICE.CHECKPOINT) {
    // 旗帜：竖杆 + 三角旗（用矩形与圆近似的对勾替代，保持纯几何）。
    children.push(polyline({
      points: [{ x: px - 7, y: py }, { x: px - 1, y: py + 6 }, { x: px + 8, y: py - 7 }],
      stroke: working ? COLORS.checkpointOn : COLORS.checkpointOff, lineWidth: 3,
    }));
    children.push(text({ x: px, y: py + 27, text: '检查点', font: '11px sans-serif', fill: COLORS.dim }));
  } else if (device.kind === DEVICE.RELAY) {
    // 中继：菱形。
    children.push(polyline({
      points: [{ x: px, y: py - 9 }, { x: px + 9, y: py }, { x: px, y: py + 9 }, { x: px - 9, y: py }],
      stroke: accent, lineWidth: 2.5, close: true,
    }));
    children.push(text({ x: px, y: py + 27, text: energized ? (working ? '中继✓' : '中继✗') : '中继', font: '11px sans-serif', fill: working ? accent : COLORS.dim }));
  } else if (device.kind === DEVICE.PUMP) {
    // 水泵：三角泵体。
    children.push(polyline({
      points: [{ x: px - 9, y: py + 8 }, { x: px - 9, y: py - 6 }, { x: px + 9, y: py + 1 }],
      stroke: accent, lineWidth: 2.5, close: true,
    }));
    children.push(text({ x: px, y: py + 27, text: '水泵', font: '11px sans-serif', fill: COLORS.dim }));
  } else {
    // 照明/加热器：灯泡（圆 + 底座）。
    children.push(circle({ x: px, y: py - 2, radius: 8, fill: working ? accent : null, stroke: accent, lineWidth: 2 }));
    children.push(rectangle({ x: px - 4, y: py + 7, width: 8, height: 4, fill: accent }));
    children.push(text({ x: px, y: py + 27, text: `负载${device.load}`, font: '11px sans-serif', fill: COLORS.dim }));
  }

  // 负载数字（检查点/中继/水泵也标注）。
  if (device.kind !== DEVICE.LIGHT) {
    children.push(text({ x: px + 15, y: py - 14, text: `${device.load}`, font: 'bold 11px sans-serif', fill: COLORS.dim }));
  }
  return group({ children });
}

function squadNode(squad, index) {
  const { px, py } = cellCenter(squad.x, squad.y);
  const color = index === 0 ? COLORS.squadA : COLORS.squadB;
  return group({ zIndex: 8, children: [
    circle({ x: px, y: py, radius: 15, fill: color, stroke: '#0e1726', lineWidth: 2 }),
    text({ x: px, y: py + 1, text: index === 0 ? 'A' : 'B', font: 'bold 15px sans-serif', fill: '#0e1726' }),
  ] });
}

function headerNode(state) {
  const width = state.level.tiles[0].length * CELL + PAD * 2;
  const { level } = state;
  const batteryInfo = level.sources
    .filter((source) => source.kind === SOURCE.BATTERY)
    .map((source) => `${source.id}: ${Math.round(state.charges.get(source.id) ?? 0)}`)
    .join('   ');
  const cp = state.report?.checkpoints ?? { lit: 0, total: 0 };
  const statusText = state.status === 'won' ? '✔ 送电成功'
    : state.status === 'lost' ? '✘ 电量耗尽' : '检修中';
  return group({ zIndex: 9, children: [
    rectangle({ x: 0, y: 0, width, height: HEADER - 10, fill: '#0b1320' }),
    text({ x: PAD, y: 24, text: level.name, font: 'bold 20px sans-serif', fill: COLORS.text, align: 'left' }),
    text({ x: PAD, y: 50, text: `回合 ${state.turn}`, font: '14px sans-serif', fill: COLORS.dim, align: 'left' }),
    text({ x: PAD + 90, y: 50, text: `检查点 ${cp.lit}/${cp.total}`, font: '14px sans-serif', fill: COLORS.dim, align: 'left' }),
    text({ x: PAD + 220, y: 50, text: batteryInfo || '固定电网（不耗电）', font: '14px sans-serif', fill: COLORS.battery, align: 'left' }),
    text({ x: width - PAD, y: 24, text: statusText, font: 'bold 16px sans-serif',
      fill: state.status === 'won' ? COLORS.checkpointOn : state.status === 'lost' ? '#ff7a7a' : COLORS.dim, align: 'right' }),
  ] });
}

export function renderScene(state) {
  const rows = state.level.tiles.length;
  const cols = state.level.tiles[0].length;
  const width = cols * CELL + PAD * 2;
  const height = rows * CELL + HEADER + PAD;

  const children = [
    rectangle({ width, height, fill: COLORS.bg }),
  ];

  // 地形。
  for (let y = 0; y < rows; y += 1) {
    for (let x = 0; x < cols; x += 1) {
      children.push(tileNode(state, x, y));
    }
  }

  // 线缆（固定线在下层，普通线在上层）。
  for (const edge of state.fixedWires) children.push(group({ zIndex: 3, children: [wireNode(state, edge, true)] }));
  for (const edge of state.wires) children.push(group({ zIndex: 4, children: [wireNode(state, edge, false)] }));

  // 电源与设备。
  for (const source of state.level.sources) {
    children.push(group({ zIndex: 5, children: [sourceNode(state, source)] }));
  }
  const statuses = workingMap(state);
  for (const device of state.level.devices) {
    children.push(group({ zIndex: 6, children: [deviceNode(state, device, statuses.get(device.id))] }));
  }

  // 小队。
  state.squads.forEach((squad, index) => children.push(squadNode(squad, index)));

  children.push(headerNode(state));

  return { scene: group({ children }), width, height };
}

export { COLORS };
