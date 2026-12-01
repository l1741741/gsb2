// 浏览器界面：复用仓库里的 Canvas 场景渲染器，把引擎状态画成左右两块层面板。
import { CanvasRenderer } from '../../renderer/src/renderer.js';
import { group, rectangle, circle } from '../../renderer/src/scene.js';
import {
  TOP,
  createGame,
  applyAction,
  undo,
  replay,
  hashState,
  isWon,
  doorOpen,
  platePressed,
} from './engine.js';
import { LEVELS } from './levels.js';

const TILE = 44;
const PANEL_GAP = 56;
const MARGIN = 16;

const COLORS = {
  floor: ['#2e3648', '#272c3d'],
  wall: ['#7b8494', '#4c5364'],
  player: '#facc15',
  box: '#c2703d',
  swapTile: '#8b5cf6',
  plate: '#22d3ee',
  doorClosed: '#ef4444',
  doorOpen: '#22c55e',
  exit: '#34d399',
  windowEdge: '#f472b6',
  veil: '#0b0e17',
};

const REASON_TEXT = {
  blocked: '被墙或关闭的门挡住了',
  'box-blocked': '箱子前面被堵住了',
  'no-swap-tile': '脚下这一层没有交换格',
  'wall-collision': '交换后会有角色或箱子撞进墙里，整个交换已取消',
  'door-collision': '交换后会有实体落进关闭的门里，整个交换已取消',
};

const canvas = document.querySelector('#board');
const ctx = canvas.getContext('2d');
const renderer = new CanvasRenderer(ctx);
const hud = {
  level: document.querySelector('#level-name'),
  hint: document.querySelector('#level-hint'),
  turn: document.querySelector('#turn'),
  message: document.querySelector('#message'),
};

let levelIndex = 0;
let game = createGame(LEVELS[levelIndex]);
let view = game; // 回放期间指向回放用的临时对局
let replayTimer = null;

function setMessage(text) {
  hud.message.textContent = text;
}

function loadLevel(index) {
  stopReplay();
  levelIndex = index;
  game = createGame(LEVELS[levelIndex]);
  view = game;
  setMessage(LEVELS[levelIndex].hint ?? '');
  render();
}

function resetLevel() {
  loadLevel(levelIndex);
  setMessage('已重开本关');
}

function describe(result) {
  if (result.ok) return '';
  return REASON_TEXT[result.reason] ?? `操作无效：${result.reason}`;
}

function doAction(action) {
  if (replayTimer) return;
  if (isWon(game.level, game.state)) return;
  const result = applyAction(game, action);
  setMessage(result.ok ? '' : describe(result));
  if (isWon(game.level, game.state)) {
    setMessage(`过关！用了 ${game.state.turn} 回合。按 N 重开，或切换到下一关。`);
  }
  render();
}

function doUndo() {
  if (replayTimer) return;
  if (undo(game)) {
    setMessage(`已撤销，回到第 ${game.state.turn} 回合`);
  } else {
    setMessage('没有可撤销的回合');
  }
  render();
}

function stopReplay() {
  if (replayTimer) {
    clearInterval(replayTimer);
    replayTimer = null;
  }
  view = game;
}

// 回放严格复演当前行动日志；日志在撤销时被截断，所以回放不会走进被放弃的分支。
function startReplay() {
  if (replayTimer || game.log.length === 0) {
    if (game.log.length === 0) setMessage('还没有行动记录可回放');
    return;
  }
  const log = game.log.slice();
  const expected = hashState(game.state);
  const replayGame = createGame(LEVELS[levelIndex]);
  let step = 0;
  view = replayGame;
  setMessage(`回放中 0/${log.length}`);
  render();
  replayTimer = setInterval(() => {
    if (step < log.length) {
      const result = applyAction(replayGame, log[step]);
      step += 1;
      if (!result.ok) {
        stopReplay();
        setMessage(`回放分歧：第 ${step} 步无法执行（${describe(result)}）`);
        render();
        return;
      }
      setMessage(`回放中 ${step}/${log.length}`);
      render();
      return;
    }
    stopReplay();
    const matched = hashState(replayGame.state) === expected;
    setMessage(matched ? `回放完成，${log.length} 步与当前局面完全一致` : '回放分歧：终局不一致');
    render();
  }, 320);
}

function panelOffset(layer) {
  const panelWidth = game.level.width * TILE;
  return layer === TOP ? MARGIN : MARGIN + panelWidth + PANEL_GAP;
}

function buildScene(g) {
  const { level, state } = g;
  const nodes = [];
  const activeLayer = state.player.layer;

  for (let layer = 0; layer < 2; layer += 1) {
    const ox = panelOffset(layer);
    const oy = MARGIN + 24;
    const cells = [];

    for (let y = 0; y < level.height; y += 1) {
      for (let x = 0; x < level.width; x += 1) {
        const px = x * TILE;
        const py = y * TILE;
        const isWall = level.walls[layer][y * level.width + x] === 1;
        cells.push(rectangle({
          x: px, y: py, width: TILE - 1, height: TILE - 1,
          fill: isWall ? COLORS.wall[layer] : COLORS.floor[layer],
        }));
      }
    }

    for (const tile of level.swapTiles) {
      if (tile.layer !== layer) continue;
      cells.push(circle({
        x: tile.x * TILE + TILE / 2, y: tile.y * TILE + TILE / 2,
        radius: TILE / 4, fill: COLORS.swapTile, opacity: 0.9,
      }));
    }
    for (const plate of level.plates) {
      if (plate.layer !== layer) continue;
      cells.push(circle({
        x: plate.x * TILE + TILE / 2, y: plate.y * TILE + TILE / 2,
        radius: TILE / 3.2,
        fill: platePressed(level, state, plate) ? COLORS.plate : null,
        stroke: COLORS.plate, lineWidth: 2,
      }));
    }
    for (const exit of level.exits) {
      if (exit.layer !== layer) continue;
      cells.push(rectangle({
        x: exit.x * TILE + 8, y: exit.y * TILE + 8,
        width: TILE - 16, height: TILE - 16,
        fill: null, stroke: COLORS.exit, lineWidth: 3,
      }));
    }
    for (const door of level.doors) {
      if (door.layer !== layer) continue;
      const open = doorOpen(level, state, door);
      cells.push(rectangle({
        x: door.x * TILE + 3, y: door.y * TILE + 3,
        width: TILE - 7, height: TILE - 7,
        fill: open ? null : COLORS.doorClosed,
        stroke: open ? COLORS.doorOpen : COLORS.doorClosed,
        lineWidth: 3,
      }));
    }

    // 交换窗口描边（用四条细矩形拼出边框）。
    for (const win of level.windows) {
      const t = 3;
      const wx = win.x * TILE;
      const wy = win.y * TILE;
      const ww = win.w * TILE;
      const wh = win.h * TILE;
      const edge = { fill: COLORS.windowEdge, opacity: 0.75 };
      cells.push(rectangle({ x: wx, y: wy, width: ww, height: t, ...edge }));
      cells.push(rectangle({ x: wx, y: wy + wh - t, width: ww, height: t, ...edge }));
      cells.push(rectangle({ x: wx, y: wy, width: t, height: wh, ...edge }));
      cells.push(rectangle({ x: wx + ww - t, y: wy, width: t, height: wh, ...edge }));
    }

    for (const box of state.boxes) {
      if (box.layer !== layer) continue;
      cells.push(rectangle({
        x: box.x * TILE + 6, y: box.y * TILE + 6,
        width: TILE - 12, height: TILE - 12,
        fill: COLORS.box, stroke: '#7c3f16', lineWidth: 2, zIndex: 2,
      }));
    }
    if (state.player.layer === layer) {
      cells.push(circle({
        x: state.player.x * TILE + TILE / 2, y: state.player.y * TILE + TILE / 2,
        radius: TILE / 3, fill: COLORS.player, stroke: '#a16207', lineWidth: 2, zIndex: 3,
      }));
    }

    const panelChildren = [group({ children: cells })];
    if (layer !== activeLayer) {
      panelChildren.push(rectangle({
        x: 0, y: 0, width: level.width * TILE, height: level.height * TILE,
        fill: COLORS.veil, opacity: 0.45, zIndex: 5,
      }));
    }
    nodes.push(group({ x: ox, y: oy, children: panelChildren }));
  }
  return group({ children: nodes });
}

function render() {
  const { level, state } = view;
  canvas.width = level.width * TILE * 2 + PANEL_GAP + MARGIN * 2;
  canvas.height = level.height * TILE + MARGIN * 2 + 24;
  renderer.render(buildScene(view));

  ctx.fillStyle = '#e5e7eb';
  ctx.font = '14px system-ui, sans-serif';
  ctx.textBaseline = 'top';
  const labels = ['表层（第 0 层）', '下层（第 1 层）'];
  for (let layer = 0; layer < 2; layer += 1) {
    const active = state.player.layer === layer;
    ctx.fillStyle = active ? '#facc15' : '#9ca3af';
    ctx.fillText(`${labels[layer]}${active ? ' ◀ 角色在此' : ''}`, panelOffset(layer), MARGIN);
  }

  hud.level.textContent = level.name;
  hud.turn.textContent = `回合 ${state.turn} · 已记录 ${game.log.length} 步`;
}

const KEY_DIRS = {
  ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right',
  w: 'up', s: 'down', a: 'left', d: 'right',
  W: 'up', S: 'down', A: 'left', D: 'right',
};

window.addEventListener('keydown', (event) => {
  if (KEY_DIRS[event.key]) {
    event.preventDefault();
    doAction({ type: 'move', dir: KEY_DIRS[event.key] });
  } else if (event.key === ' ') {
    event.preventDefault();
    doAction({ type: 'swap' });
  } else if (event.key === 'z' || event.key === 'Z' || event.key === 'u') {
    doUndo();
  } else if (event.key === 'r' || event.key === 'R') {
    startReplay();
  } else if (event.key === 'n' || event.key === 'N') {
    resetLevel();
  } else if (event.key === '1' || event.key === '2') {
    loadLevel(Number(event.key) - 1);
  }
});

document.querySelector('#btn-undo').addEventListener('click', doUndo);
document.querySelector('#btn-replay').addEventListener('click', startReplay);
document.querySelector('#btn-reset').addEventListener('click', resetLevel);
document.querySelector('#btn-level-1').addEventListener('click', () => loadLevel(0));
document.querySelector('#btn-level-2').addEventListener('click', () => loadLevel(1));

render();
setMessage(LEVELS[0].hint);
