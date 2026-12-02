import { applyAction, beamFootprint, createGame, isVictory, replay, restart, undo } from '../src/engine.js';
import { LEVELS, SOLUTIONS, getLevel } from '../src/levels.js';
import { key, lineCells, same } from '../src/hex.js';
import {
  boardBounds,
  drawConveyorArrow,
  hexToPixel,
  pixelToHex,
  traceHex,
} from '../src/view.js';

const canvas = document.querySelector('#board');
const ctx = canvas.getContext('2d');
const HEX_SIZE = 34;

const state = {
  levelIndex: 0,
  game: null,
  level: null,
  replayTimer: null,
};

const DIR_LABELS = ['东', '东北', '西北', '西', '西南', '东南'];
const DIR_PAD_LAYOUT = [
  { dir: 2, label: '西北 d2' }, { dir: 1, label: '东北 d1' }, { dir: 0, label: '东 d0' },
  { dir: 3, label: '西 d3' }, { dir: 4, label: '西南 d4' }, { dir: 5, label: '东南 d5' },
];

function currentLevel() {
  return LEVELS[state.levelIndex];
}

function newGame(level = currentLevel()) {
  stopReplay();
  state.level = level;
  state.game = createGame(level);
  render();
}

// ---------- 渲染 ----------

function viewTransform() {
  const bounds = boardBounds(state.level, HEX_SIZE);
  const scaleX = (canvas.width - 48) / bounds.width;
  const scaleY = (canvas.height - 48) / bounds.height;
  const scale = Math.min(scaleX, scaleY, 1.6);
  const size = HEX_SIZE * scale;
  const ox = canvas.width / 2 - ((bounds.minX + bounds.maxX) / 2) * scale;
  const oy = canvas.height / 2 - ((bounds.minY + bounds.maxY) / 2) * scale;
  return { size, ox, oy };
}

function toScreen(q, r) {
  const { size, ox, oy } = viewTransform();
  const p = hexToPixel(q, r, size);
  return { x: p.x + ox, y: p.y + oy };
}

function render() {
  const { size } = viewTransform();
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  drawFloor(size);
  drawTarget(size);
  drawConveyors(size);
  drawObstacles(size);
  drawBeam(size);
  drawCarriers(size);
  drawHoverHint(size);
  syncPanel();
}

function drawFloor(size) {
  for (const cell of state.level.floor) {
    const { x, y } = toScreen(cell.q, cell.r);
    traceHex(ctx, x, y, size - 1);
    ctx.fillStyle = '#17314b';
    ctx.fill();
    ctx.strokeStyle = '#2c4d6b';
    ctx.lineWidth = 1;
    ctx.stroke();
  }
}

function drawObstacles(size) {
  for (const cell of state.level.obstacles) {
    const { x, y } = toScreen(cell.q, cell.r);
    traceHex(ctx, x, y, size - 2);
    ctx.fillStyle = '#5b2f2c';
    ctx.fill();
    ctx.strokeStyle = '#a05a4f';
    ctx.stroke();
    ctx.fillStyle = '#d8a09a';
    ctx.font = `${size * 0.5}px sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('✕', x, y + 1);
  }
}

function drawConveyors(size) {
  for (const belt of state.level.conveyors) {
    const { x, y } = toScreen(belt.q, belt.r);
    traceHex(ctx, x, y, size - 2);
    ctx.fillStyle = '#3a4a26';
    ctx.fill();
    ctx.strokeStyle = '#7c9148';
    ctx.stroke();
    ctx.strokeStyle = '#cfe08a';
    ctx.lineWidth = 2;
    drawConveyorArrow(ctx, x, y, size, belt.dir);
  }
}

function drawTarget(size) {
  const { target } = state.level;
  for (const cell of lineCells(target.anchor, target.dir, state.level.beam.length)) {
    const { x, y } = toScreen(cell.q, cell.r);
    traceHex(ctx, x, y, size - 3);
    ctx.strokeStyle = '#8fe0a8';
    ctx.lineWidth = 2.5;
    ctx.setLineDash([6, 5]);
    ctx.stroke();
    ctx.setLineDash([]);
  }
  const anchorPx = toScreen(target.anchor.q, target.anchor.r);
  ctx.fillStyle = '#8fe0a8';
  ctx.beginPath();
  ctx.arc(anchorPx.x, anchorPx.y, size * 0.12, 0, Math.PI * 2);
  ctx.fill();
}

function drawBeam(size) {
  const cells = beamFootprint(state.game);
  for (let i = 0; i < cells.length; i += 1) {
    const cell = cells[i];
    const { x, y } = toScreen(cell.q, cell.r);
    traceHex(ctx, x, y, size - 4);
    const grad = ctx.createLinearGradient(x - size, y - size, x + size, y + size);
    grad.addColorStop(0, '#c98a3d');
    grad.addColorStop(1, '#8a5a23');
    ctx.fillStyle = grad;
    ctx.fill();
    ctx.strokeStyle = '#f0c47a';
    ctx.lineWidth = 1.5;
    ctx.stroke();
    if (i === 0) {
      // 锚点端画朝向箭头，体现“带朝向的长件”。
      ctx.fillStyle = '#1b2a38';
      ctx.font = `bold ${size * 0.42}px sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('◆', x, y + 1);
    }
  }
}

function drawCarriers(size) {
  for (const carrier of state.game.carriers) {
    const { x, y } = toScreen(carrier.cell.q, carrier.cell.r);
    const color = carrier.id === 'A' ? '#6fc3ff' : '#ff9d7a';
    ctx.beginPath();
    ctx.arc(x, y, size * 0.34, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
    ctx.strokeStyle = '#0d1826';
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.fillStyle = '#0d1826';
    ctx.font = `bold ${size * 0.4}px sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(carrier.id, x, y + 1);
    if (carrier.grip) {
      ctx.strokeStyle = color;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(x, y, size * 0.44, 0, Math.PI * 2);
      ctx.stroke();
    }
  }
}

let hoverCell = null;
function drawHoverHint(size) {
  if (!hoverCell) return;
  if (!state.level.floor.some((c) => same(c, hoverCell))) return;
  const { x, y } = toScreen(hoverCell.q, hoverCell.r);
  traceHex(ctx, x, y, size - 1);
  ctx.strokeStyle = 'rgba(240,180,90,0.8)';
  ctx.lineWidth = 2;
  ctx.stroke();
}

// ---------- 面板同步 ----------

function syncPanel() {
  const game = state.game;
  document.querySelector('#turn-dot').className = `dot ${game.turn}`;
  document.querySelector('#turn-label').textContent = `轮到 ${game.turn}`;
  const status = document.querySelector('#status');
  status.textContent = game.won ? '已完成' : `步数 ${game.log.length}`;
  status.className = game.won ? 'victory' : '';
  document.querySelector('#log').textContent = game.log
    .map((a, i) => `${String(i + 1).padStart(2, '0')}. ${describeAction(a)}`)
    .join('\n');
  document.querySelector('#btn-undo').disabled = game.history.length === 0 || game.replaying;
}

function describeAction(a) {
  switch (a.type) {
    case 'walk':
    case 'translate':
      return `${a.type} ${a.actor} -> ${DIR_LABELS[a.dir]}`;
    case 'rotate':
      return `rotate ${a.actor} pivot=${a.pivot} ${a.steps > 0 ? 'CCW' : 'CW'}`;
    case 'grab':
    case 'release':
      return `${a.type} ${a.actor}`;
    case 'handoff':
      return `handoff by ${a.actor}`;
    default:
      return JSON.stringify(a);
  }
}

function showMessage(outcome) {
  const box = document.querySelector('#message');
  box.textContent = outcome.message;
  box.className = outcome.ok ? 'ok' : 'err';
}

// ---------- 动作分发 ----------

function dispatch(action) {
  if (state.game.replaying) return;
  const outcome = applyAction(state.game, action);
  showMessage(outcome);
  render();
}

function buildDirPad() {
  const pad = document.querySelector('#dir-pad');
  pad.innerHTML = '';
  for (const item of DIR_PAD_LAYOUT) {
    const btn = document.createElement('button');
    btn.textContent = item.label;
    btn.addEventListener('click', () => {
      const actor = state.game.turn;
      const holder = state.game.carriers.find((c) => c.id === actor);
      // 持件时走 translate（需双人支撑），空手时走 walk。
      dispatch({ type: holder.grip ? 'translate' : 'walk', actor, dir: item.dir });
    });
    pad.appendChild(btn);
  }
}

document.querySelectorAll('[data-act]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const actor = state.game.turn;
    const type = btn.dataset.act;
    if (type === 'rotate') {
      dispatch({ type, actor, pivot: btn.dataset.pivot, steps: Number(btn.dataset.steps) });
    } else {
      dispatch({ type, actor });
    }
  });
});

document.querySelector('#btn-undo').addEventListener('click', () => {
  showMessage(undo(state.game));
  render();
});

document.querySelector('#btn-restart').addEventListener('click', () => {
  state.game = restart(currentLevel());
  showMessage({ ok: true, message: '已重开本关。' });
  render();
});

// 回放：从关卡初始态按日志逐步重放，节奏可视化。
function stopReplay() {
  if (state.replayTimer) {
    clearInterval(state.replayTimer);
    state.replayTimer = null;
  }
  if (state.game) state.game.replaying = false;
}

document.querySelector('#btn-replay').addEventListener('click', () => {
  const actions = structuredClone(state.game.log);
  if (actions.length === 0) {
    showMessage({ ok: false, message: '当前没有可回放的动作。' });
    return;
  }
  stopReplay();
  state.game = createGame(currentLevel());
  state.game.replaying = true;
  let index = 0;
  showMessage({ ok: true, message: `开始回放，共 ${actions.length} 步……` });
  state.replayTimer = setInterval(() => {
    if (index >= actions.length) {
      stopReplay();
      const consistent = isVictory(state.game) === isVictory(replay(currentLevel(), actions));
      showMessage({ ok: true, message: `回放结束，终局与原局${consistent ? '完全一致' : '不一致（错误）'}。` });
      render();
      return;
    }
    const outcome = applyAction(state.game, actions[index]);
    index += 1;
    if (!outcome.ok) {
      stopReplay();
      showMessage({ ok: false, message: `回放中断：${outcome.message}` });
    }
    render();
  }, 650);
});

document.querySelector('#btn-solve').addEventListener('click', () => {
  const level = currentLevel();
  const actions = SOLUTIONS[level.id];
  stopReplay();
  state.game = createGame(level);
  state.game.replaying = true;
  let index = 0;
  showMessage({ ok: true, message: '自动演示解法……' });
  state.replayTimer = setInterval(() => {
    if (index >= actions.length) {
      stopReplay();
      showMessage({ ok: true, message: isVictory(state.game) ? '解法演示完成，定位成功！' : '演示结束但未胜利（错误）' });
      render();
      return;
    }
    const outcome = applyAction(state.game, actions[index]);
    index += 1;
    if (!outcome.ok) {
      stopReplay();
      showMessage({ ok: false, message: `演示中断：${outcome.message}` });
    }
    render();
  }, 700);
});

// 关卡切换
const select = document.querySelector('#level-select');
for (const level of LEVELS) {
  const opt = document.createElement('option');
  opt.value = level.id;
  opt.textContent = level.name;
  select.appendChild(opt);
}
select.addEventListener('change', () => {
  state.levelIndex = LEVELS.findIndex((l) => l.id === select.value);
  newGame();
});

// 鼠标悬停显示格坐标
canvas.addEventListener('mousemove', (event) => {
  const rect = canvas.getBoundingClientRect();
  const x = (event.clientX - rect.left) * (canvas.width / rect.width);
  const y = (event.clientY - rect.top) * (canvas.height / rect.height);
  const { size, ox, oy } = viewTransform();
  const local = { x: x - ox, y: y - oy };
  hoverCell = pixelToHex(local.x, local.y, size);
  render();
});
canvas.addEventListener('mouseleave', () => { hoverCell = null; render(); });
canvas.addEventListener('click', () => {
  if (hoverCell) showMessage({ ok: true, message: `格坐标 (q=${hoverCell.q}, r=${hoverCell.r})，键 ${key(hoverCell.q, hoverCell.r)}` });
});

// 键盘：WASD 风格六方向 + 撤销
window.addEventListener('keydown', (event) => {
  const map = { q: 2, w: 1, e: 0, a: 3, z: 4, x: 5 };
  const dir = map[event.key.toLowerCase()];
  if (dir !== undefined) {
    const actor = state.game.turn;
    const holder = state.game.carriers.find((c) => c.id === actor);
    dispatch({ type: holder.grip ? 'translate' : 'walk', actor, dir });
  } else if (event.key === 'u' || event.key === 'U') {
    showMessage(undo(state.game));
    render();
  }
});

buildDirPad();
newGame(getLevel('L1'));
