// Hive Haul — browser controller.
//
// All rules live in engine.js. This module turns input into actions, paints
// the board, and drives undo/restart/replay through Session.

import {
  ENDS,
  beamCells,
  createState,
  describeFailure,
  endCell,
  handleCells,
  normalizeLevel,
} from '../src/engine.js';
import { DIRECTIONS, fromPixel, hexDistance, key, normalizeDir, toPixel } from '../src/hex.js';
import { SCENARIOS } from '../src/levels.js';
import { Session } from '../src/session.js';
import { astar } from '../src/solver.js';

const SIZE = 46;
const COLORS = {
  floor: '#132638',
  floorAlt: '#162c40',
  floorEdge: '#24425a',
  blocked: '#3a2933',
  blockedEdge: '#6d4353',
  conveyor: '#16403f',
  conveyorStripe: 'rgba(94, 196, 186, 0.16)',
  conveyorEdge: '#3f8a86',
  arrow: '#7fe0d1',
  target: 'rgba(240, 196, 90, 0.16)',
  targetEdge: '#f0c45a',
  beam: '#c9a25e',
  beamEdge: '#8c6b36',
  beamNose: '#f2d38b',
  beamNosePip: '#5b4318',
  workers: ['#66b6ff', '#ff9f6e'],
  workerEdges: ['#173f66', '#6b351c'],
  grip: '#e8f4ff',
  handle: 'rgba(200,225,240,0.45)',
  outline: 'rgba(150,190,220,0.30)',
};

const canvas = document.querySelector('#board');
const context = canvas.getContext('2d');
const ui = {
  title: document.querySelector('#level-title'),
  subtitle: document.querySelector('#level-subtitle'),
  hint: document.querySelector('#level-hint'),
  status: document.querySelector('#status'),
  turns: document.querySelector('#turn-list'),
  moves: document.querySelector('#move-count'),
  handoffs: document.querySelector('#handoff-count'),
  win: document.querySelector('#win-panel'),
  undo: document.querySelector('#undo'),
  restart: document.querySelector('#restart'),
  replay: document.querySelector('#replay'),
  handoff: document.querySelector('#handoff'),
  grip: document.querySelector('#grip'),
  rotateButtons: [
    ['#rotate-head-cw', 'head', 1],
    ['#rotate-head-ccw', 'head', -1],
    ['#rotate-tail-cw', 'tail', 1],
    ['#rotate-tail-ccw', 'tail', -1],
  ].map(([selector, end, turns]) => ({ element: document.querySelector(selector), end, turns })),
  scenarios: document.querySelector('#scenario-buttons'),
};

let scenarioIndex = 0;
let level = null;
let session = null;
let errorMessage = '';
let hovered = null;
let replaying = false;
let errorTimer = null;

// ---------------------------------------------------------------------------
// Session lifecycle
// ---------------------------------------------------------------------------

function loadScenario(index) {
  scenarioIndex = index;
  level = normalizeLevel(SCENARIOS[index]);
  session = new Session(level);
  errorMessage = '';
  hovered = null;
  replaying = false;
  ui.win.hidden = true;
  buildScenarioButtons();
  render();
}

function retry(action) {
  if (replaying || !session) return false;
  closeError();
  const result = session.perform(action);
  if (!result.ok) {
    showError(describeFailure(result));
    paint();
    return false;
  }
  ui.win.hidden = !session.won;
  render();
  return true;
}

function undo() {
  if (replaying || !session) return;
  closeError();
  const changed = session.undo();
  if (!changed) showError('没有可撤销的动作');
  ui.win.hidden = true;
  render();
}

function restart() {
  if (replaying) return;
  loadScenario(scenarioIndex);
}

async function replaySolution() {
  if (replaying || !session) return;
  const actions = level.solution ?? findSolution();
  if (!actions || actions.length === 0) {
    showError('没有内置解法，也没有找到可回放的路线');
    return;
  }
  replaying = true;
  ui.win.hidden = true;
  closeError();
  session.restart();
  render();
  for (const action of actions) {
    await sleep(340);
    const result = session.perform(action);
    if (!result.ok) {
      showError(`回放中断：${describeFailure(result)}`);
      break;
    }
    render();
    if (session.won) ui.win.hidden = false;
  }
  replaying = false;
  render();
}

function findSolution() {
  const result = astar(level, createState(level), {
    maxNodes: 60000,
    allowedTypes: ['move', 'grip', 'handoff', 'translate', 'rotate'],
  });
  return result.ok ? result.actions : null;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// Status and panels
// ---------------------------------------------------------------------------

function showError(message) {
  errorMessage = message;
  clearTimeout(errorTimer);
  errorTimer = setTimeout(() => {
    errorMessage = '';
    render();
  }, 4600);
  render();
}

function closeError() {
  errorMessage = '';
  clearTimeout(errorTimer);
}

function buildScenarioButtons() {
  ui.scenarios.replaceChildren();
  SCENARIOS.forEach((scenario, index) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = index === scenarioIndex ? 'scenario active' : 'scenario';
    button.textContent = scenario.name;
    button.disabled = replaying;
    button.addEventListener('click', () => {
      if (!replaying) loadScenario(index);
    });
    ui.scenarios.append(button);
  });
}

function render() {
  const scenario = SCENARIOS[scenarioIndex];
  ui.title.textContent = scenario.name;
  ui.subtitle.textContent = scenario.subtitle ?? '';
  ui.hint.textContent = scenario.hint ?? '';
  ui.moves.textContent = String(session.actions.length);
  ui.handoffs.textContent = level.handoffLimit === null
    ? String(session.state.handoffs)
    : `${session.state.handoffs} / ${level.handoffLimit}`;
  for (const button of [ui.undo, ui.restart, ui.replay, ui.handoff, ui.grip]) button.disabled = replaying;
  for (const button of ui.rotateButtons) button.element.disabled = replaying;
  ui.undo.disabled = replaying || !session.canUndo();
  const activeWorker = session.state.workers[session.state.active];
  ui.grip.textContent = activeWorker && activeWorker.grip ? '松开当前端点 (G)' : '扶住端点 (G)';

  ui.turns.replaceChildren();
  for (const worker of session.state.workers) {
    const item = document.createElement('li');
    item.className = 'worker';
    if (worker.id === session.state.active && !session.won) item.classList.add('active');
    const dot = document.createElement('span');
    dot.className = 'dot';
    dot.style.background = COLORS.workers[worker.id];
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = worker.name;
    const detail = document.createElement('span');
    detail.className = 'detail';
    detail.textContent = worker.grip ? `扶着${worker.grip === 'head' ? '前' : '后'}端` : '空手';
    item.append(dot, name, detail);
    ui.turns.append(item);
  }

  if (errorMessage) {
    ui.status.textContent = errorMessage;
    ui.status.className = 'status error';
  } else if (session.won) {
    ui.status.textContent = `归位成功，共 ${session.actions.length} 步。按 U 撤销或 R 重开。`;
    ui.status.className = 'status good';
  } else if (replaying) {
    ui.status.textContent = '正在回放动作……';
    ui.status.className = 'status';
  } else {
    const active = session.state.workers[session.state.active];
    const held = session.state.workers.every((worker) => worker.grip);
    const support = held ? '两端已扶稳，可以平移或绕端旋转。' : '两端都扶住后才能平移或旋转。';
    ui.status.textContent = `轮到 ${active.name}。${support}`;
    ui.status.className = 'status';
  }
  paint();
}

// ---------------------------------------------------------------------------
// Painting
// ---------------------------------------------------------------------------

function boardTransform() {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  const radius = level.radius;
  for (let q = -radius; q <= radius; q += 1) {
    for (let r = Math.max(-radius, -q - radius); r <= Math.min(radius, -q + radius); r += 1) {
      const point = toPixel({ q, r }, SIZE);
      minX = Math.min(minX, point.x);
      maxX = Math.max(maxX, point.x);
      minY = Math.min(minY, point.y);
      maxY = Math.max(maxY, point.y);
    }
  }
  const padding = SIZE * (1.6 + Math.sqrt(3) / 2);
  const spanX = maxX - minX + padding * 2;
  const spanY = maxY - minY + padding * 2;
  const scale = Math.min(canvas.width / spanX, canvas.height / spanY);
  const centerX = (minX + maxX) / 2;
  const centerY = (minY + maxY) / 2;
  return {
    scale,
    toScreen(cellValue) {
      const point = toPixel(cellValue, SIZE);
      return {
        x: (point.x - centerX) * scale + canvas.width / 2,
        y: (point.y - centerY) * scale + canvas.height / 2,
      };
    },
    toCell(x, y) {
      return fromPixel(
        (x - canvas.width / 2) / scale + centerX,
        (y - canvas.height / 2) / scale + centerY,
        SIZE,
      );
    },
    hexRadius: SIZE * scale,
  };
}

function boardCells() {
  const cells = [];
  const radius = level.radius;
  for (let q = -radius; q <= radius; q += 1) {
    for (let r = Math.max(-radius, -q - radius); r <= Math.min(radius, -q + radius); r += 1) {
      const cellValue = { q, r };
      if (level.inBounds(cellValue)) cells.push(cellValue);
    }
  }
  return cells;
}

function hexPath(center, radius) {
  context.beginPath();
  for (let i = 0; i < 6; i += 1) {
    const angle = ((60 * i - 90) * Math.PI) / 180;
    const x = center.x + Math.cos(angle) * radius;
    const y = center.y + Math.sin(angle) * radius;
    if (i === 0) context.moveTo(x, y);
    else context.lineTo(x, y);
  }
  context.closePath();
}

function paint() {
  if (!level || !session) return;
  context.clearRect(0, 0, canvas.width, canvas.height);
  const transform = boardTransform();
  paintFloor(transform);
  paintConveyor(transform);
  paintTarget(transform);
  paintHandles(transform);
  paintBeam(transform);
  paintWorkers(transform);
  paintHover(transform);
}

function paintFloor(transform) {
  for (const cellValue of boardCells()) {
    const center = transform.toScreen(cellValue);
    const radius = transform.hexRadius * 0.94;
    hexPath(center, radius);
    const blocked = level.isBlocked(cellValue);
    const alt = (cellValue.q - cellValue.r) % 2 === 0;
    context.fillStyle = blocked ? COLORS.blocked : (alt ? COLORS.floor : COLORS.floorAlt);
    context.fill();
    context.strokeStyle = blocked ? COLORS.blockedEdge : COLORS.floorEdge;
    context.lineWidth = 1;
    context.stroke();
  }
}

function paintConveyor(transform) {
  const belt = level.conveyor;
  if (!belt) return;
  const direction = DIRECTIONS[belt.dir];
  for (const cellValue of belt.cells) {
    const center = transform.toScreen(cellValue);
    const radius = transform.hexRadius * 0.9;
    hexPath(center, radius);
    context.save();
    context.fillStyle = COLORS.conveyor;
    context.fill();
    context.clip();
    // Stripes perpendicular to travel.
    const step = 13 * transform.scale;
    context.strokeStyle = COLORS.conveyorStripe;
    context.lineWidth = 5 * transform.scale;
    context.beginPath();
    for (let offset = -radius * 2; offset <= radius * 2; offset += step) {
      const nx = -direction.r;
      const ny = direction.q;
      const px = center.x + nx * offset;
      const py = center.y + ny * offset;
      context.moveTo(px, py);
      context.lineTo(px + direction.q * radius * 2, py + direction.r * radius * 2);
    }
    context.stroke();
    context.restore();
    hexPath(center, radius);
    context.strokeStyle = COLORS.conveyorEdge;
    context.lineWidth = 2;
    context.stroke();

    // Arrow at the cell centre.
    const tip = transform.toScreen({
      q: cellValue.q + direction.q * 0.42,
      r: cellValue.r + direction.r * 0.42,
    });
    const tail = transform.toScreen({
      q: cellValue.q - direction.q * 0.28,
      r: cellValue.r - direction.r * 0.28,
    });
    context.strokeStyle = COLORS.arrow;
    context.fillStyle = COLORS.arrow;
    context.lineWidth = 3;
    context.beginPath();
    context.moveTo(tail.x, tail.y);
    context.lineTo(tip.x, tip.y);
    context.stroke();
    const angle = Math.atan2(tip.y - tail.y, tip.x - tail.x);
    const head = 9 * transform.scale;
    context.beginPath();
    context.moveTo(tip.x, tip.y);
    context.lineTo(tip.x - Math.cos(angle - 0.5) * head, tip.y - Math.sin(angle - 0.5) * head);
    context.lineTo(tip.x - Math.cos(angle + 0.5) * head, tip.y - Math.sin(angle + 0.5) * head);
    context.closePath();
    context.fill();
  }
}

function paintTarget(transform) {
  const target = level.target;
  for (const cellValue of target.cells) {
    const center = transform.toScreen(cellValue);
    hexPath(center, transform.hexRadius * 0.86);
    context.fillStyle = COLORS.target;
    context.fill();
    context.setLineDash([6, 5]);
    context.strokeStyle = COLORS.targetEdge;
    context.lineWidth = 2;
    context.stroke();
    context.setLineDash([]);
  }
  // Nose direction marker on the target's head cell.
  const direction = DIRECTIONS[target.dir];
  const center = transform.toScreen(target.head);
  const tip = transform.toScreen({
    q: target.head.q + direction.q * 0.4,
    r: target.head.r + direction.r * 0.4,
  });
  context.strokeStyle = COLORS.targetEdge;
  context.lineWidth = 2.5;
  context.beginPath();
  context.moveTo(center.x, center.y);
  context.lineTo(tip.x, tip.y);
  context.stroke();
  context.fillStyle = COLORS.targetEdge;
  context.beginPath();
  context.arc(tip.x, tip.y, 3.5 * transform.scale, 0, Math.PI * 2);
  context.fill();
}

function paintHandles(transform) {
  const handles = handleCells(session.state.beam);
  for (const end of ENDS) {
    const center = transform.toScreen(handles[end]);
    const holder = session.state.workers.find((worker) => worker.grip === end);
    context.beginPath();
    context.arc(center.x, center.y, transform.hexRadius * 0.22, 0, Math.PI * 2);
    context.strokeStyle = holder ? COLORS.workers[holder.id] : COLORS.handle;
    context.lineWidth = holder ? 3 : 1.5;
    context.setLineDash(holder ? [] : [4, 4]);
    context.stroke();
    context.setLineDash([]);
  }
}

function paintBeam(transform) {
  const cells = beamCells(session.state.beam);
  const centers = cells.map((cellValue) => transform.toScreen(cellValue));
  const halfWidth = transform.hexRadius * 0.4;
  if (centers.length > 1) {
    context.lineCap = 'round';
    context.lineWidth = halfWidth * 2;
    context.strokeStyle = COLORS.beam;
    context.beginPath();
    context.moveTo(centers[0].x, centers[0].y);
    for (const center of centers.slice(1)) context.lineTo(center.x, center.y);
    context.stroke();
    context.lineWidth = 1.5;
    context.strokeStyle = COLORS.beamEdge;
    context.stroke();
    context.lineCap = 'butt';
  }
  for (const center of centers) {
    context.beginPath();
    context.arc(center.x, center.y, halfWidth, 0, Math.PI * 2);
    context.fillStyle = COLORS.beam;
    context.fill();
    context.strokeStyle = COLORS.beamEdge;
    context.lineWidth = 1.5;
    context.stroke();
  }
  // Nose cap and direction pip.
  const nose = centers[0];
  context.beginPath();
  context.arc(nose.x, nose.y, halfWidth * 0.88, 0, Math.PI * 2);
  context.fillStyle = COLORS.beamNose;
  context.fill();
  const direction = DIRECTIONS[normalizeDir(session.state.beam.dir)];
  const tip = transform.toScreen({
    q: session.state.beam.head.q + direction.q * 0.36,
    r: session.state.beam.head.r + direction.r * 0.36,
  });
  context.strokeStyle = COLORS.beamNosePip;
  context.lineWidth = 3;
  context.beginPath();
  context.moveTo(nose.x, nose.y);
  context.lineTo(tip.x, tip.y);
  context.stroke();
}

function paintWorkers(transform) {
  const radius = transform.hexRadius;
  for (const worker of session.state.workers) {
    const center = transform.toScreen(worker.cell);
    if (worker.grip) {
      const end = transform.toScreen(endCell(session.state.beam, worker.grip));
      context.strokeStyle = COLORS.grip;
      context.lineWidth = 2;
      context.globalAlpha = 0.7;
      context.beginPath();
      context.moveTo(center.x, center.y);
      context.lineTo(end.x, end.y);
      context.stroke();
      context.globalAlpha = 1;
    }
    context.beginPath();
    context.arc(center.x, center.y, radius * 0.3, 0, Math.PI * 2);
    context.fillStyle = COLORS.workers[worker.id];
    context.fill();
    context.strokeStyle = COLORS.workerEdges[worker.id];
    context.lineWidth = 3;
    context.stroke();
    if (worker.id === session.state.active && !session.won) {
      context.beginPath();
      context.arc(center.x, center.y, radius * 0.44, 0, Math.PI * 2);
      context.strokeStyle = '#ffffff';
      context.lineWidth = 2;
      context.setLineDash([5, 4]);
      context.stroke();
      context.setLineDash([]);
    }
    context.fillStyle = '#eef5fb';
    context.font = `600 ${Math.max(10, Math.round(radius * 0.2))}px ui-sans-serif, system-ui, sans-serif`;
    context.textAlign = 'center';
    context.textBaseline = 'middle';
    context.fillText(worker.name, center.x, center.y - radius * 0.55);
  }
}

function paintHover(transform) {
  if (!hovered) return;
  const active = session.state.workers[session.state.active];
  const adjacent = active && !active.grip && hexDistance(active.cell, hovered) === 1;
  const center = transform.toScreen(hovered);
  hexPath(center, transform.hexRadius * 0.88);
  context.strokeStyle = adjacent ? 'rgba(255,255,255,0.6)' : COLORS.outline;
  context.lineWidth = 2;
  context.stroke();
}

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------

function screenPoint(event) {
  const rect = canvas.getBoundingClientRect();
  return {
    x: ((event.clientX - rect.left) / rect.width) * canvas.width,
    y: ((event.clientY - rect.top) / rect.height) * canvas.height,
  };
}

function cellAt(event) {
  const point = screenPoint(event);
  const cellValue = boardTransform().toCell(point.x, point.y);
  return level.inBounds(cellValue) ? cellValue : null;
}

canvas.addEventListener('pointermove', (event) => {
  const next = cellAt(event);
  const changed = (hovered === null) !== (next === null) || (hovered && next && key(hovered) !== key(next));
  hovered = next;
  if (changed) paint();
});

canvas.addEventListener('pointerleave', () => {
  hovered = null;
  paint();
});

canvas.addEventListener('pointerdown', (event) => {
  if (replaying) return;
  const target = cellAt(event);
  if (!target) return;
  const state = { ...session.state };
  const active = state.workers[state.active];

  // Clicking a bearer only reports turn order; actions come from the keyboard
  // and buttons so the pointer path stays unambiguous.
  const clickedWorker = state.workers.find((worker) => key(worker.cell) === key(target));
  if (clickedWorker) {
    if (clickedWorker.id !== state.active) {
      showError(`轮到 ${active.name}，还不能操作 ${clickedWorker.name}`);
    } else {
      showError(`${active.name} 已选中；用方向键平移，或按 G 扶住 / 松开`);
    }
    return;
  }

  // A click on a neighbouring cell walks the active bearer there.
  if (!active.grip) {
    const delta = { q: target.q - active.cell.q, r: target.r - active.cell.r };
    const dir = DIRECTIONS.findIndex((direction) => direction.q === delta.q && direction.r === delta.r);
    if (dir !== -1) {
      retry({ type: 'move', worker: active.id, dir });
      return;
    }
  }
  showError('请点击当前搬运者相邻的格子，或点击搬运者本人');
});

function handoff() {
  if (replaying) return;
  const active = session.state.workers[session.state.active];
  if (!active.grip) {
    showError('空手无法交接；先站到把手格上扶住一端');
    return;
  }
  const other = session.state.workers.find((worker) => worker.id !== active.id);
  retry({ type: 'handoff', from: active.id, to: other.id, end: active.grip });
}

function toggleGrip() {
  if (replaying) return;
  const active = session.state.workers[session.state.active];
  if (active.grip) {
    retry({ type: 'release', worker: active.id, end: active.grip });
    return;
  }
  // Standing on a free handle means the bearer can take that end.
  const handles = handleCells(session.state.beam);
  const grips = session.state.workers.filter((worker) => worker.grip).map((worker) => worker.grip);
  if (key(active.cell) === key(handles.head) && !grips.includes('head')) {
    retry({ type: 'grip', worker: active.id, end: 'head' });
    return;
  }
  if (key(active.cell) === key(handles.tail) && !grips.includes('tail')) {
    retry({ type: 'grip', worker: active.id, end: 'tail' });
    return;
  }
  showError(`${active.name} 不在空闲的把手格上，无法扶住端点`);
}

function rotate(end, turns) {
  if (replaying) return;
  retry({ type: 'rotate', end, turns });
}

const TRANSLATE_KEYS = {
  ArrowRight: 0,
  ArrowDown: 1,
  KeyQ: 2,
  ArrowLeft: 3,
  ArrowUp: 4,
  KeyE: 5,
};

const ROTATE_KEYS = {
  Digit1: { end: 'head', turns: 1 },
  Digit2: { end: 'head', turns: -1 },
  Digit4: { end: 'tail', turns: 1 },
  Digit5: { end: 'tail', turns: -1 },
};

window.addEventListener('keydown', (event) => {
  if (replaying) return;
  if (event.target instanceof HTMLElement && ['INPUT', 'TEXTAREA', 'SELECT'].includes(event.target.tagName)) return;
  if (event.metaKey || event.ctrlKey) {
    if (event.code === 'KeyZ') {
      event.preventDefault();
      undo();
    }
    return;
  }
  if (event.code === 'KeyU') {
    event.preventDefault();
    undo();
    return;
  }
  if (event.code === 'KeyR') {
    event.preventDefault();
    restart();
    return;
  }
  if (event.code === 'KeyG') {
    event.preventDefault();
    toggleGrip();
    return;
  }
  if (event.code === 'Space') {
    event.preventDefault();
    handoff();
    return;
  }
  if (event.code === 'Tab') {
    event.preventDefault();
    return;
  }
  if (TRANSLATE_KEYS[event.code] !== undefined) {
    event.preventDefault();
    retry({ type: 'translate', dir: TRANSLATE_KEYS[event.code] });
    return;
  }
  if (ROTATE_KEYS[event.code]) {
    event.preventDefault();
    const base = ROTATE_KEYS[event.code];
    retry({ type: 'rotate', end: base.end, turns: base.turns * (event.shiftKey ? 2 : 1) });
  }
});

ui.undo.addEventListener('click', undo);
ui.restart.addEventListener('click', restart);
ui.replay.addEventListener('click', replaySolution);
ui.handoff.addEventListener('click', handoff);
ui.grip.addEventListener('click', toggleGrip);
for (const button of ui.rotateButtons) {
  button.element.addEventListener('click', () => rotate(button.end, button.turns));
}

loadScenario(0);
