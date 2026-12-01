import { CanvasRenderer } from '../../renderer/src/renderer.js';
import { BLOCK_REASONS, POLARITY, Session, resolveField } from './engine.js';
import { LEVELS } from './levels.js';
import { CELL, VIEW, buildScene } from './render.js';

const canvas = document.querySelector('#board');
const context = canvas.getContext('2d');
const renderer = new CanvasRenderer(context);

const ui = {
  levelName: document.querySelector('#level-name'),
  turn: document.querySelector('#turn'),
  polarity: document.querySelector('#polarity'),
  blocked: document.querySelector('#blocked'),
  log: document.querySelector('#log'),
  banner: document.querySelector('#banner'),
  buttons: {
    toggle: document.querySelector('#btn-toggle'),
    undo: document.querySelector('#btn-undo'),
    restart: document.querySelector('#btn-restart'),
    replay: document.querySelector('#btn-replay'),
    levels: [...document.querySelectorAll('[data-level]')],
  },
};

let levelIndex = 0;
let session = new Session(LEVELS[levelIndex]);
let replaying = false;
let replayTimer = null;
let lastEvents = null;

const MOVE_REJECT = {
  wall: '推车被墙挡住',
  part: '推车被零件挡住',
  pole: '推车被磁桩挡住',
};

function logLine(message) {
  const line = document.createElement('div');
  line.textContent = message;
  ui.log.prepend(line);
  while (ui.log.children.length > 8) ui.log.lastChild.remove();
}

function describeEvents(events) {
  const bits = [];
  for (const m of events.moves) bits.push(`${m.id} 移动`);
  for (const b of events.blocks) bits.push(`${b.id} ${BLOCK_REASONS[b.reason] ?? b.reason}`);
  return bits.length ? bits.join('；') : '无零件移动';
}

function render() {
  const state = session.state;
  const preview = resolveField(state);

  canvas.width = state.level.width * CELL;
  canvas.height = state.level.height * CELL;
  renderer.render(buildScene(state, preview));

  ui.levelName.textContent = state.level.name;
  ui.turn.textContent = `回合 ${state.turn}`;
  const attracting = state.polarity === POLARITY.attract;
  ui.polarity.textContent = attracting ? '当前极性：吸' : '当前极性：斥';
  ui.polarity.style.background = attracting ? VIEW.COLOR_ATTRACT : VIEW.COLOR_REPEL;

  ui.blocked.replaceChildren();
  if (preview.blocks.length === 0) {
    const li = document.createElement('li');
    li.textContent = '（无受阻零件）';
    li.className = 'dim';
    ui.blocked.append(li);
  } else {
    for (const b of preview.blocks) {
      const li = document.createElement('li');
      li.textContent = `零件 ${b.id}：${BLOCK_REASONS[b.reason] ?? b.reason}`;
      ui.blocked.append(li);
    }
  }

  ui.banner.hidden = !state.won;
  if (state.won) ui.banner.textContent = `完成！共 ${state.turn} 回合`;
}

function act(action) {
  if (replaying || session.state.won) return;
  const result = session.act(action);
  if (!result.ok) {
    logLine(MOVE_REJECT[result.reason] ?? '无法执行');
    return;
  }
  lastEvents = result.events;
  logLine(`回合 ${session.state.turn}：${describeEvents(lastEvents)}`);
  render();
}

function undo() {
  if (replaying) return;
  if (session.undo()) {
    logLine('撤销一步');
    render();
  }
}

function restart() {
  if (replaying) return;
  session.restart();
  logLine('已重开');
  render();
}

function replay() {
  if (replaying || session.history.length === 0) return;
  replaying = true;
  const recorder = session.beginReplay();
  logLine('回放中…');
  render();
  replayTimer = setInterval(() => {
    if (recorder.hasNext()) {
      const result = recorder.step();
      if (result?.ok) logLine(`回放 回合 ${session.state.turn}：${describeEvents(result.events)}`);
      render();
    } else {
      clearInterval(replayTimer);
      replayTimer = null;
      replaying = false;
      logLine('回放结束');
      render();
    }
  }, 450);
}

function loadLevel(index) {
  if (replaying) return;
  levelIndex = index;
  session = new Session(LEVELS[levelIndex]);
  lastEvents = null;
  ui.log.replaceChildren();
  logLine(`进入 ${LEVELS[levelIndex].name}`);
  render();
}

const KEY_ACTIONS = {
  ArrowUp: { type: 'move', dir: 'up' },
  ArrowDown: { type: 'move', dir: 'down' },
  ArrowLeft: { type: 'move', dir: 'left' },
  ArrowRight: { type: 'move', dir: 'right' },
  w: { type: 'move', dir: 'up' },
  s: { type: 'move', dir: 'down' },
  a: { type: 'move', dir: 'left' },
  d: { type: 'move', dir: 'right' },
};

document.addEventListener('keydown', (event) => {
  if (event.key in KEY_ACTIONS) {
    event.preventDefault();
    act(KEY_ACTIONS[event.key]);
  } else if (event.key === ' ') {
    event.preventDefault();
    act({ type: 'toggle' });
  } else if (event.key === 'u') undo();
  else if (event.key === 'r') restart();
  else if (event.key === 'p') replay();
  else if (event.key === '1' || event.key === '2') loadLevel(Number(event.key) - 1);
});

ui.buttons.toggle.addEventListener('click', () => act({ type: 'toggle' }));
ui.buttons.undo.addEventListener('click', undo);
ui.buttons.restart.addEventListener('click', restart);
ui.buttons.replay.addEventListener('click', replay);
ui.buttons.levels.forEach((btn) =>
  btn.addEventListener('click', () => loadLevel(Number(btn.dataset.level))));

logLine(`进入 ${LEVELS[0].name}`);
render();
