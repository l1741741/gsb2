// Demo controller: keyboard + button input, undo / restart / replay, and the
// status panel explaining intended moves and blocking reasons. All game
// logic lives in ../src; this file only wires DOM events to it.

import { LEVELS } from '../levels/levels.js';
import { DIRS } from '../src/model.js';
import {
  createGame,
  applyAction,
  undo,
  restart,
  ACTIONS,
} from '../src/game.js';
import { solve } from '../src/solver.js';
import { replayLevel } from '../src/replay.js';
import {
  draw,
  preview,
  cartStepPreview,
  reasonText,
  theme,
} from '../src/view.js';

const canvas = document.querySelector('#board');
const ctx = canvas.getContext('2d');
const levelSelect = document.querySelector('#level-select');
const statusEl = document.querySelector('#status');
const turnEl = document.querySelector('#turn');
const historyEl = document.querySelector('#history-count');
const poleText = document.querySelector('#pole-text');
const poleDot = document.querySelector('#pole-dot');
const colors = theme();

let levelIndex = 0;
let game = createGame(LEVELS[0]);
let hoverDir = null;
let replayTimer = null;

for (const [index, level] of LEVELS.entries()) {
  const option = document.createElement('option');
  option.value = String(index);
  option.textContent = level.name;
  levelSelect.append(option);
}

function render() {
  const cartPreview = hoverDir
    ? cartStepPreview(game.level, game.state, hoverDir)
    : null;
  draw(ctx, game.level, game.state, {
    lastReport: game.lastReport,
    cartPreview,
  });
  turnEl.textContent = String(game.state.turn);
  historyEl.textContent = String(game.history.length);
  poleText.textContent = `当前极性 ${game.state.cart.pole}`;
  poleDot.style.background =
    game.state.cart.pole === 'N' ? colors.cartN : colors.cartS;
  renderStatus(cartPreview);
}

function renderStatus(cartPreview) {
  const lines = [];
  const intents = preview(game.level, game.state);

  // Live intended directions for every influenced part.
  const influenced = [...intents.values()].filter((i) => i.dir);
  if (influenced.length === 0) {
    lines.push('<div>当前没有零件与手推车同行/同列（或被墙隔断），磁场无作用。</div>');
  } else {
    for (const intent of influenced) {
      const part = game.state.parts.find((p) => p.id === intent.partId);
      const forceZh = intent.force === 'attract' ? '吸引' : '排斥';
      lines.push(
        `<div>零件 ${part.pole}(${part.x},${part.y}) 受<b>${forceZh}</b>，拟向 ` +
        `<b>${dirZh(intent.dir.id)}</b> 移动一格。</div>`,
      );
    }
  }

  // Blocking reasons from the last committed turn.
  if (game.lastReport?.blocked?.length) {
    for (const blocked of game.lastReport.blocked) {
      lines.push(
        `<div class="block">✋ 零件 ${blocked.partId} 被挡：${reasonText(blocked.reason)}</div>`,
      );
    }
  }

  // Cart step legality preview.
  if (cartPreview && !cartPreview.legal) {
    lines.push(
      `<div class="block">手推车无法${dirZh(hoverDir)}：${reasonText(cartPreview.reason)}</div>`,
    );
  }

  // Most recent rejected input.
  if (game.lastRejection) {
    lines.push(
      `<div class="block">输入未生效（不耗回合）：${reasonText(game.lastRejection.reason)}</div>`,
    );
  }

  if (game.won) {
    lines.push('<div class="ok">✔ 所有零件已到达匹配标记，关卡完成！</div>');
  }
  statusEl.innerHTML = lines.join('');
}

function dirZh(id) {
  return { up: '上', down: '下', left: '左', right: '右' }[id] ?? id;
}

function commit(action) {
  stopReplay();
  const outcome = applyAction(game, action);
  if (!outcome.ok) {
    // Rejection is surfaced through game.lastRejection on next render.
  }
  render();
}

function doUndo() {
  stopReplay();
  undo(game);
  render();
}

function doRestart() {
  stopReplay();
  restart(game);
  render();
}

async function doReplay() {
  stopReplay();
  const solution = solve(game.level);
  if (!solution.solvable) {
    statusEl.innerHTML = '<div class="block">求解器未找到解法。</div>';
    return;
  }
  // Replay rebuilds every frame from the initial state and verifies reports.
  const replay = replayLevel(game.level, solution.actions);
  if (!replay.ok) {
    statusEl.innerHTML = `<div class="block">回放校验失败：${replay.failure}</div>`;
    return;
  }
  restart(game);
  for (const frame of replay.frames) {
    await wait(650);
    applyAction(game, frame.action);
    render();
  }
  statusEl.innerHTML += '<div class="ok">回放结束：每回合均由初始状态重放校验通过。</div>';
}

function wait(ms) {
  return new Promise((resolve) => {
    replayTimer = setTimeout(resolve, ms);
  });
}

function stopReplay() {
  if (replayTimer) {
    clearTimeout(replayTimer);
    replayTimer = null;
  }
}

// --- DOM wiring -------------------------------------------------------------

document.querySelector('#toggle').addEventListener('click', () => {
  commit({ type: ACTIONS.toggle });
});
document.querySelector('#undo').addEventListener('click', doUndo);
document.querySelector('#restart').addEventListener('click', doRestart);
document.querySelector('#replay').addEventListener('click', doReplay);

for (const button of document.querySelectorAll('[data-dir]')) {
  const dir = button.dataset.dir;
  button.addEventListener('click', () => commit({ type: ACTIONS.move, dir }));
  button.addEventListener('mouseenter', () => {
    hoverDir = dir;
    render();
  });
  button.addEventListener('mouseleave', () => {
    hoverDir = null;
    render();
  });
}

levelSelect.addEventListener('change', () => {
  stopReplay();
  levelIndex = Number(levelSelect.value);
  game = createGame(LEVELS[levelIndex]);
  render();
});

const KEY_TO_DIR = {
  ArrowUp: 'up',
  ArrowDown: 'down',
  ArrowLeft: 'left',
  ArrowRight: 'right',
  w: 'up',
  s: 'down',
  a: 'left',
  d: 'right',
};

window.addEventListener('keydown', (event) => {
  if (event.key in KEY_TO_DIR || ('wsad'.includes(event.key))) {
    const dir = KEY_TO_DIR[event.key];
    if (dir) {
      event.preventDefault();
      commit({ type: ACTIONS.move, dir });
    }
    return;
  }
  if (event.key === ' ') {
    event.preventDefault();
    commit({ type: ACTIONS.toggle });
  } else if (event.key === 'z' || event.key === 'Z') {
    doUndo();
  } else if (event.key === 'r' || event.key === 'R') {
    doRestart();
  } else if (event.key === 'p' || event.key === 'P') {
    doReplay();
  }
});

// Hover preview also follows arrow-key focus via the dpad buttons.
for (const button of document.querySelectorAll('[data-dir]')) {
  button.addEventListener('focus', () => {
    hoverDir = button.dataset.dir;
    render();
  });
  button.addEventListener('blur', () => {
    hoverDir = null;
    render();
  });
}

render();
