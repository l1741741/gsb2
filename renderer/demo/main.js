import { CanvasRenderer } from '../src/renderer.js';
import { applyAction, createInitialState, loadLevel, replay } from '../src/engine.js';
import { buildScene, describeStatus } from '../src/view.js';

const canvas = document.querySelector('#board');
const context = canvas.getContext('2d');
const renderer = new CanvasRenderer(context);

const refs = {
  levelName: document.querySelector('#level-name'),
  turn: document.querySelector('#turn'),
  active: document.querySelector('#active'),
  length: document.querySelector('#length'),
  linkA: document.querySelector('#link-a'),
  linkB: document.querySelector('#link-b'),
  route: document.querySelector('#route'),
  error: document.querySelector('#error'),
  win: document.querySelector('#win'),
  release: document.querySelector('#release'),
  reconnect: document.querySelector('#reconnect'),
  undo: document.querySelector('#undo'),
  replay: document.querySelector('#replay'),
};

// history 保存每个回合结束后的状态；actions 保存成功执行的操作串，用于重放。
let levelIndex = 0;
let history = [];
let actions = [];
let lastError = '';

const current = () => history[history.length - 1];

function render() {
  const level = loadLevel(levelIndex);
  const state = current();
  const scene = buildScene(level, state);
  canvas.width = scene.width;
  canvas.height = scene.height;
  renderer.render(scene.root);

  const status = describeStatus(level, state, lastError);
  refs.levelName.textContent = status.levelName;
  refs.turn.textContent = String(status.turn);
  refs.active.textContent = status.active;
  refs.length.textContent = `${status.used} / ${status.maxLength}`;
  refs.linkA.textContent = status.linkedA ? '已连接' : '已脱接';
  refs.linkB.textContent = status.linkedB ? '已连接' : '已脱接';
  refs.route.textContent = state.cable
    .map((cell) => `(${cell.x},${cell.y})`)
    .join(' → ');
  refs.error.textContent = status.lastError;
  refs.win.hidden = !status.won;
  refs.undo.disabled = history.length <= 1;
  refs.replay.disabled = actions.length === 0;
  refs.release.disabled = state.won;
  refs.reconnect.disabled = state.won;
}

function startLevel(index) {
  levelIndex = index;
  history = [createInitialState(index)];
  actions = [];
  lastError = '';
  render();
}

// 所有操作都走同一入口：被引擎拒绝时保持状态与回合号不变，只给出提示。
function dispatch(action, errorText) {
  const state = current();
  const next = applyAction(state, action);
  if (next === state) {
    lastError = errorText;
    render();
    return;
  }
  history.push(next);
  actions.push(action);
  lastError = '';
  render();
}

function move(dir) {
  const robot = current().active;
  const names = { up: '上', down: '下', left: '左', right: '右' };
  dispatch(
    { type: 'move', robot, dir },
    `${robot} 向${names[dir]}移动被拒绝：撞墙/越界/超出线长/非柱折弯，本回合不落步`,
  );
}

document.querySelectorAll('[data-dir]').forEach((button) => {
  button.addEventListener('click', () => move(button.dataset.dir));
});

refs.release.addEventListener('click', () => {
  dispatch(
    { type: 'release', robot: current().active },
    '只能在接线点（青色圆环）释放，且另一端必须仍在线上',
  );
});

refs.reconnect.addEventListener('click', () => {
  dispatch(
    { type: 'reconnect', robot: current().active },
    '只能在接线点沿无遮挡直线重新连接，且新线长不能超过上限',
  );
});

refs.undo.addEventListener('click', () => {
  if (history.length <= 1) return;
  history.pop();
  actions.pop();
  lastError = '';
  render();
});

document.querySelector('#restart').addEventListener('click', () => startLevel(levelIndex));

// 确定性自检：把本局成功操作串从头重放，结果必须与当前状态完全一致。
refs.replay.addEventListener('click', () => {
  const replayed = replay(levelIndex, actions);
  const live = current();
  const same = JSON.stringify(replayed) === JSON.stringify(live);
  if (same) {
    lastError = `重放 ${actions.length} 步成功：状态与当前完全一致`;
  } else {
    lastError = '重放结果与当前状态不一致（不应发生）';
  }
  render();
});

document.querySelectorAll('[data-level]').forEach((button) => {
  button.addEventListener('click', () => startLevel(Number(button.dataset.level)));
});

const keyMap = {
  ArrowUp: 'up', KeyW: 'up',
  ArrowDown: 'down', KeyS: 'down',
  ArrowLeft: 'left', KeyA: 'left',
  ArrowRight: 'right', KeyD: 'right',
};

window.addEventListener('keydown', (event) => {
  const dir = keyMap[event.code];
  if (dir) {
    event.preventDefault();
    move(dir);
    return;
  }
  if (event.code === 'KeyQ') refs.release.click();
  if (event.code === 'KeyE') refs.reconnect.click();
  if (event.code === 'KeyZ') refs.undo.click();
  if (event.code === 'KeyR') document.querySelector('#restart').click();
});

startLevel(0);
