// 停电检修练习：离线交互演示。无外部资源、无网络请求，直接用 Canvas 2D 渲染。
import { CanvasRenderer } from '../../renderer/src/renderer.js';
import {
  applyMove,
  applyRewire,
  createGame,
  exportReplay,
  parseReplay,
  replayGame,
  undo,
} from '../src/engine.js';
import { IllegalActionError, edgeKey, parseEdge } from '../src/model.js';
import { LEVELS, getLevel } from '../src/levels.js';
import { BUILTIN_REPLAYS } from '../src/replays.js';
import { CELL, HEADER, PAD, renderScene } from '../src/render.js';

const canvas = document.querySelector('#board');
const ctx = canvas.getContext('2d');
const renderer = new CanvasRenderer(ctx);

const messageEl = document.querySelector('#message');
const logEl = document.querySelector('#log');
const briefEl = document.querySelector('#brief');
const undoBtn = document.querySelector('#undo');
const restartBtn = document.querySelector('#restart');
const exportBtn = document.querySelector('#export');
const builtinBtn = document.querySelector('#builtin-replay');
const replayStepBtn = document.querySelector('#replay-step');
const replayAllBtn = document.querySelector('#replay-all');
const importInput = document.querySelector('#import');
const modeHint = document.querySelector('#mode-hint');

let state = createGame(LEVELS[0]);
let selectedSquad = 0;
let mode = 'move';
let pendingEndpoint = null; // 改接模式下已选中的第一个端点
let playback = null; // { replay, index, state }

const MODE_HINTS = {
  move: '点击与当前小队相邻的可通行格，移动一格（消耗一个回合）。',
  rewire: '依次点击两个相邻格，切换它们之间的线缆：有线则拆除、无线则接上。',
};

function setMessage(text, kind = '') {
  messageEl.textContent = text;
  messageEl.className = kind;
}

function appendLog(title, report) {
  const wrap = document.createElement('div');
  const head = document.createElement('div');
  head.textContent = `— 回合 ${report.turn} · ${title} —`;
  head.style.color = '#cfe0f5';
  wrap.append(head);
  for (const line of report.log) {
    const entry = document.createElement('div');
    entry.textContent = line;
    wrap.append(entry);
  }
  if (report.status === 'won') {
    const win = document.createElement('div');
    win.textContent = '✔ 所有检查点已送电，任务成功！';
    win.style.color = '#7cfc9a';
    wrap.append(win);
  } else if (report.status === 'lost') {
    const lose = document.createElement('div');
    lose.textContent = '✘ 所有电池耗尽且检查点未完成，任务失败（可撤销或重开）。';
    lose.style.color = '#ff7a7a';
    wrap.append(lose);
  }
  logEl.append(wrap);
  logEl.scrollTop = logEl.scrollHeight;
}

function draw() {
  const { scene, width, height } = renderScene(state);
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
  renderer.render(scene, { width, height });

  // 改接模式下高亮已选端点与当前小队。
  const squad = state.squads[selectedSquad];
  highlightCell(squad.x, squad.y, 'rgba(77,208,225,0.55)', 3);
  if (pendingEndpoint) {
    highlightCell(pendingEndpoint.x, pendingEndpoint.y, 'rgba(255,210,70,0.85)', 4);
  }
  syncControls();
}

function highlightCell(x, y, color, lineWidth) {
  const px = PAD + x * CELL;
  const py = HEADER + y * CELL;
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = lineWidth;
  ctx.strokeRect(px + 2, py + 2, CELL - 4, CELL - 4);
  ctx.restore();
}

function syncControls() {
  undoBtn.disabled = state.history.length === 0;
  const running = state.status === 'running';
  document.querySelectorAll('[data-mode]').forEach((btn) => {
    btn.disabled = !running;
    btn.classList.toggle('active', btn.dataset.mode === mode);
  });
  document.querySelectorAll('[data-squad]').forEach((btn) => {
    btn.classList.toggle('active', Number(btn.dataset.squad) === selectedSquad);
  });
  modeHint.textContent = MODE_HINTS[mode];
  replayStepBtn.disabled = !playback || playback.index >= playback.replay.actions.length;
  replayAllBtn.disabled = replayStepBtn.disabled;
}

function cellFromEvent(event) {
  const rect = canvas.getBoundingClientRect();
  const scaleX = canvas.width / rect.width;
  const scaleY = canvas.height / rect.height;
  const px = (event.clientX - rect.left) * scaleX;
  const py = (event.clientY - rect.top) * scaleY;
  const x = Math.floor((px - PAD) / CELL);
  const y = Math.floor((py - HEADER) / CELL);
  if (y < 0 || y >= state.level.tiles.length || x < 0 || x >= state.level.tiles[0].length) {
    return null;
  }
  return { x, y };
}

canvas.addEventListener('click', (event) => {
  if (state.status !== 'running') {
    setMessage('对局已结束，请撤销、重开或载入回放。', 'err');
    return;
  }
  const cell = cellFromEvent(event);
  if (!cell) return;
  const squadId = state.squads[selectedSquad].id;

  try {
    if (mode === 'move') {
      const report = applyMove(state, squadId, cell);
      setMessage(`移动完成，当前回合 ${state.turn}。`, 'ok');
      appendLog(`${squadId} 移动到 (${cell.x}, ${cell.y})`, report);
    } else {
      if (!pendingEndpoint) {
        pendingEndpoint = cell;
        setMessage(`已选端点 (${cell.x}, ${cell.y})，请点击相邻格确定线段。`);
        draw();
        return;
      }
      const a = pendingEndpoint;
      const b = cell;
      pendingEndpoint = null;
      const existed = state.wires.has(edgeKey(a, b));
      const report = applyRewire(state, squadId, a, b);
      setMessage(`${existed ? '拆除' : '接上'}线段 (${a.x},${a.y})–(${b.x},${b.y})，回合 ${state.turn}。`, 'ok');
      appendLog(`${squadId} ${existed ? '拆除' : '接上'}线段`, report);
    }
  } catch (error) {
    pendingEndpoint = null;
    if (error instanceof IllegalActionError) {
      setMessage(`非法动作（不消耗回合）：${error.message}`, 'err');
    } else {
      setMessage(error.message, 'err');
    }
  }
  draw();
});

document.querySelectorAll('[data-squad]').forEach((btn) => {
  btn.addEventListener('click', () => {
    selectedSquad = Number(btn.dataset.squad);
    pendingEndpoint = null;
    draw();
  });
});

document.querySelectorAll('[data-mode]').forEach((btn) => {
  btn.addEventListener('click', () => {
    mode = btn.dataset.mode;
    pendingEndpoint = null;
    setMessage(mode === 'move' ? '移动模式：点击相邻格。' : '改接模式：依次点击线段两端。');
    draw();
  });
});

undoBtn.addEventListener('click', () => {
  if (state.history.length === 0) return;
  const report = undo(state);
  pendingEndpoint = null;
  setMessage(`已撤销，回到回合 ${state.turn}。`, 'ok');
  appendLog('撤销一步', report);
  draw();
});

restartBtn.addEventListener('click', () => loadLevel(state.level.id));

function loadLevel(levelId) {
  const level = getLevel(levelId);
  state = createGame(level);
  playback = null;
  pendingEndpoint = null;
  selectedSquad = 0;
  mode = 'move';
  briefEl.textContent = level.brief;
  logEl.innerHTML = '';
  appendLog('开局结算', state.report);
  setMessage(`已载入「${level.name}」。`, 'ok');
  draw();
}

document.querySelector('#level-buttons').addEventListener('click', (event) => {
  const btn = event.target.closest('button[data-level]');
  if (!btn) return;
  loadLevel(btn.dataset.level);
});

for (const level of LEVELS) {
  const btn = document.createElement('button');
  btn.dataset.level = level.id;
  btn.textContent = level.name;
  document.querySelector('#level-buttons').append(btn);
}

// ---- 回放：导出 / 导入 / 单步 / 连放 ----------------------------------------

exportBtn.addEventListener('click', () => {
  const text = exportReplay(state, { title: state.level.name });
  const blob = new Blob([text], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `${state.level.id}-turn${state.turn}.replay.json`;
  anchor.click();
  URL.revokeObjectURL(url);
  setMessage('回放已导出为 JSON 文件。', 'ok');
});

builtinBtn.addEventListener('click', () => {
  const actions = BUILTIN_REPLAYS[state.level.id];
  if (!actions) {
    setMessage('本关暂无内置示范回放。', 'err');
    return;
  }
  playback = {
    replay: { level: state.level, actions },
    index: 0,
    state: createGame(state.level),
  };
  state = playback.state;
  pendingEndpoint = null;
  briefEl.textContent = `示范回放：${state.level.name}（共 ${actions.length} 步）`;
  logEl.innerHTML = '';
  appendLog('回放开局', state.report);
  setMessage('示范回放已载入，可用“回放单步/到底”观看。', 'ok');
  draw();
});

importInput.addEventListener('change', async () => {
  const file = importInput.files?.[0];
  if (!file) return;
  try {
    const replay = parseReplay(await file.text());
    playback = { replay, index: 0, state: createGame(replay.level) };
    state = playback.state;
    pendingEndpoint = null;
    briefEl.textContent = `回放：${replay.title || replay.levelId}（共 ${replay.actions.length} 步）`;
    logEl.innerHTML = '';
    appendLog('回放开局', state.report);
    setMessage('回放已载入，可用“回放单步/到底”观看。', 'ok');
    draw();
  } catch (error) {
    setMessage(`无法载入回放：${error.message}`, 'err');
  } finally {
    importInput.value = '';
  }
});

function applyReplayStep() {
  if (!playback || playback.index >= playback.replay.actions.length) return false;
  const action = playback.replay.actions[playback.index];
  playback.index += 1;
  if (action.type === 'move') {
    const report = applyMove(playback.state, action.squad, { x: action.x, y: action.y });
    appendLog(`回放 ${playback.index}：${action.squad} 移动`, report);
  } else {
    const { a, b } = parseEdge(action.edge);
    const report = applyRewire(playback.state, action.squad, a, b);
    appendLog(`回放 ${playback.index}：${action.squad} 改接`, report);
  }
  return true;
}

replayStepBtn.addEventListener('click', () => {
  if (applyReplayStep()) {
    setMessage(`回放进度 ${playback.index}/${playback.replay.actions.length}。`, 'ok');
    draw();
  }
});

replayAllBtn.addEventListener('click', () => {
  while (applyReplayStep()) { /* 逐步重放直到结束 */ }
  const rebuilt = replayGame(playback.replay);
  setMessage(`回放结束：状态 ${rebuilt.status}，共 ${rebuilt.turn} 回合。`, rebuilt.status === 'won' ? 'ok' : 'err');
  draw();
});

// 键盘快捷键：Z 撤销、R 重开、M/W 切换模式、1/2 切换小队。
window.addEventListener('keydown', (event) => {
  const keyName = event.key.toLowerCase();
  if (keyName === 'z') undoBtn.click();
  else if (keyName === 'r') restartBtn.click();
  else if (keyName === 'm') document.querySelector('[data-mode="move"]').click();
  else if (keyName === 'w') document.querySelector('[data-mode="rewire"]').click();
  else if (keyName === '1') document.querySelector('[data-squad="0"]').click();
  else if (keyName === '2') document.querySelector('[data-squad="1"]').click();
});

loadLevel(LEVELS[0].id);
