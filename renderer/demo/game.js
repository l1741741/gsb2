import { LEVELS, SOLUTIONS, getLevel } from '../src/levels.js';
import { DIRECTIONS, createGame } from '../src/cableGame.js';
import { CanvasRenderer } from '../src/renderer.js';
import { buildGameScene, routeText } from '../src/gameView.js';

const canvas = document.querySelector('#game');
const renderer = new CanvasRenderer(canvas.getContext('2d'));

const statusEl = document.querySelector('#status');
const turnEl = document.querySelector('#turn');
const activeEl = document.querySelector('#active');
const cableEl = document.querySelector('#cable');
const cableStateEl = document.querySelector('#cable-state');
const cableBarEl = document.querySelector('#cable-bar');
const routeAEl = document.querySelector('#route-a');
const routeBEl = document.querySelector('#route-b');
const linkAEl = document.querySelector('#link-a');
const linkBEl = document.querySelector('#link-b');
const levelTitleEl = document.querySelector('#level-title');
const levelBriefEl = document.querySelector('#level-brief');
const levelHintEl = document.querySelector('#level-hint');
const levelTabsEl = document.querySelector('#level-tabs');
const winEl = document.querySelector('#win');
const logCountEl = document.querySelector('#log-count');
const logTextEl = document.querySelector('#log-text');
const REASON_TEXT = {
  'unknown-command': '无法识别的指令',
  'unknown-robot': '未知机器人',
  'wrong-turn': '还没轮到这个机器人',
  'unknown-action': '未知动作',
  'invalid-direction': '方向不合法',
  finished: '本关已经完成',
  'out-of-bounds': '会走出工位',
  blocked: '被立柱挡住',
  occupied: '目标格有另一台机器人',
  wall: '隔墙无法通过',
  'cable-too-long': '线长超出共用卷盘（本步未执行）',
  'not-linked': '线缆本就没有连上',
  'already-linked': '线缆已经连上',
  'not-at-release-point': '只能在青色接驳点操作',
};

const state = {
  levelIndex: 0,
  game: null,
  message: '',
  // Every accepted command, in order. Only accepted commands are recorded, so
  // feeding this list back through a fresh game reproduces the same state.
  log: [],
  failed: 0,
};

let replayTimer = null;

function currentLevel() {
  return LEVELS[state.levelIndex];
}

function loadLevel(index) {
  stopReplay();
  state.levelIndex = Math.max(0, Math.min(LEVELS.length - 1, index));
  state.game = createGame(currentLevel());
  state.log = [];
  state.failed = 0;
  state.message = `轮到 ${state.game.getState().active}，选择方向或接驳动作。`;
  renderLevelTabs();
  render();
}

function stopReplay() {
  if (replayTimer) {
    clearInterval(replayTimer);
    replayTimer = null;
  }
}

function describeActive() {
  return state.game.getState().active;
}

function act(command) {
  stopReplay();
  const game = state.game;
  const robot = command.robot ?? describeActive();
  const full = { ...command, robot };
  const result = game.act(full);
  if (!result.ok) {
    state.failed += 1;
    const who = result.robot ?? robot;
    state.message = `✗ ${who}：${REASON_TEXT[result.reason] ?? result.reason}（回合、地图与线路保持不变；失败 ${state.failed} 次）`;
  } else {
    state.log.push(full);
    state.message = result.won
      ? '✓ 两个端子都已接通，线路连续，本关完成。'
      : `轮到 ${result.active}（第 ${result.turn} 回合）`;
  }
  render();
}

function move(direction) {
  act({ action: 'move', direction });
}

function releaseActive() {
  act({ action: 'release' });
}

function linkActive() {
  act({ action: 'link' });
}

function undo() {
  stopReplay();
  if (state.game.undo()) {
    state.log.pop();
    state.message = `已回退，回到第 ${state.game.getState().turn} 回合，轮到 ${describeActive()}。`;
  } else {
    state.message = '已经在起始状态，没有可回退的步骤。';
  }
  render();
}

function restart() {
  stopReplay();
  state.game.restart();
  state.log = [];
  state.message = '已重开本关，回到第 0 回合。';
  render();
}

function replayCommands(commands, label) {
  stopReplay();
  state.game.restart();
  state.log = [];
  let index = 0;
  state.message = `正在重放${label}…`;
  render();
  replayTimer = setInterval(() => {
    if (index >= commands.length || state.game.getState().won) {
      stopReplay();
      state.message = state.game.getState().won
        ? `重放结束：第 ${state.game.getState().turn} 回合完成本关。`
        : `重放结束（${state.game.getState().turn} 回合）。`;
      render();
      return;
    }
    const result = state.game.act(commands[index]);
    if (result.ok) {
      state.log.push(commands[index]);
    } else {
      stopReplay();
      state.message = `重放中断：${REASON_TEXT[result.reason] ?? result.reason}`;
    }
    index += 1;
    render();
  }, 260);
}

function replaySolution() {
  replayCommands(SOLUTIONS[currentLevel().id] ?? [], '本关解法');
}

function replayLog() {
  if (state.log.length === 0) {
    state.message = '还没有可重放的操作记录。';
    render();
    return;
  }
  replayCommands([...state.log], '操作记录');
}

function renderLevelTabs() {
  levelTabsEl.replaceChildren(...LEVELS.map((level, index) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = `${index + 1}. ${level.title}`;
    button.className = index === state.levelIndex ? 'tab active' : 'tab';
    button.addEventListener('click', () => loadLevel(index));
    return button;
  }));
}

function render() {
  const level = currentLevel();
  const description = state.game.describe();

  const scene = buildGameScene(level, description, {
    width: canvas.width,
    height: canvas.height,
  });
  renderer.render(scene);

  levelTitleEl.textContent = `第${['一', '二', '三', '四'][state.levelIndex] ?? state.levelIndex + 1}关 · ${level.title}`;
  levelBriefEl.textContent = level.brief;
  levelHintEl.textContent = level.hint;

  turnEl.textContent = String(description.turn);
  activeEl.textContent = description.active;
  activeEl.className = description.active === 'A' ? 'badge a' : 'badge b';
  cableEl.textContent = `${description.cableUse.total} / ${description.maxCableLength}`;
  cableStateEl.textContent = description.connected ? '连续' : '断开';
  cableStateEl.style.color = description.connected ? 'var(--b)' : '#e2695b';
  const ratio = Math.min(1, description.cableUse.total / description.maxCableLength);
  cableBarEl.style.width = `${Math.round(ratio * 100)}%`;
  cableBarEl.className = ratio >= 1 ? 'bar full' : ratio > 0.8 ? 'bar high' : 'bar';
  cableBarEl.setAttribute('aria-valuenow', String(description.cableUse.total));

  routeAEl.textContent = routeText(description, 'A');
  routeBEl.textContent = routeText(description, 'B');
  linkAEl.textContent = description.linked.A ? '已连接' : '已释放';
  linkAEl.className = description.linked.A ? 'state on' : 'state off';
  linkBEl.textContent = description.linked.B ? '已连接' : '已释放';
  linkBEl.className = description.linked.B ? 'state on' : 'state off';

  statusEl.textContent = state.message;
  logCountEl.textContent = `${state.log.length} 步${state.failed ? ` · 拒绝 ${state.failed} 次` : ''}`;
  logTextEl.textContent = state.log.map((entry) => {
    const action = entry.action === 'move' ? `move ${entry.direction}` : entry.action;
    return `${entry.robot}:${action}`;
  }).join(' · ');
  winEl.hidden = !description.won;
  winEl.textContent = description.won
    ? `本关完成：${description.turn} 回合，共用线缆 ${description.cableUse.total}/${description.maxCableLength}。`
    : '';

  for (const button of document.querySelectorAll('[data-action]')) {
    button.disabled = description.won;
  }
  for (const button of document.querySelectorAll('[data-direction]')) {
    button.disabled = description.won;
  }
  document.querySelector('#undo').disabled = !state.game.canUndo();
  const replayLogButton = document.querySelector('#replay-log');
  if (replayLogButton) replayLogButton.disabled = description.won || state.log.length === 0;
}

document.querySelectorAll('[data-direction]').forEach((button) => {
  button.addEventListener('click', () => move(button.dataset.direction));
});

document.querySelector('#release').addEventListener('click', releaseActive);
document.querySelector('#link').addEventListener('click', linkActive);
document.querySelector('#undo').addEventListener('click', undo);
document.querySelector('#restart').addEventListener('click', restart);
document.querySelector('#replay').addEventListener('click', replaySolution);
document.querySelector('#replay-log').addEventListener('click', replayLog);
document.querySelector('#next-level').addEventListener('click', () => {
  const next = (state.levelIndex + 1) % LEVELS.length;
  state.message = next === 0 ? '回到第一关。' : '切换到下一关。';
  loadLevel(next);
});

window.addEventListener('keydown', (event) => {
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  const key = event.key.toLowerCase();
  const keyMap = {
    arrowup: 'up', w: 'up',
    arrowdown: 'down', s: 'down',
    arrowleft: 'left', a: 'left',
    arrowright: 'right', d: 'right',
  };
  if (keyMap[key]) {
    event.preventDefault();
    move(keyMap[key]);
    return;
  }
  if (key === 'q') { event.preventDefault(); releaseActive(); return; }
  if (key === 'e') { event.preventDefault(); linkActive(); return; }
  if (key === 'u') { event.preventDefault(); undo(); }
});

// Expose only for manual inspection in the browser console; the game itself
// stays a pure module and the UI is a thin adapter over it.
window.cableGame = {
  getGame: () => state.game,
  loadLevel,
  DIRECTIONS,
  LEVELS,
  getLevel,
};

renderLevelTabs();
loadLevel(0);
