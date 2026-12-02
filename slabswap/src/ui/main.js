// 浏览器控制器：把纯引擎/会话/回放模块接到 Canvas 渲染与 DOM 控件上。
// 所有规则判定都在 src/engine.js 中；本文件只负责输入、节拍、绘制与界面状态。

import { LEVELS, LEVEL_BY_ID } from '../levels.js';
import { GameSession } from '../session.js';
import { exportReplay, parseReplay, replayFileName } from '../replay.js';
import { deriveMechanisms, isWon } from '../engine.js';
import { drawScene } from './render.js';

const STORAGE_KEY = 'slabswap.save.v1';
const REPLAY_STEP_MS = 320;

const canvas = document.querySelector('#board');
const levelNameEl = document.querySelector('#level-name');
const turnInfoEl = document.querySelector('#turn-info');
const modeBadgeEl = document.querySelector('#mode-badge');
const hintEl = document.querySelector('#level-hint');
const messageEl = document.querySelector('#message');
const victoryEl = document.querySelector('#victory');
const victoryStatsEl = document.querySelector('#victory-stats');
const replayBarEl = document.querySelector('#replay-bar');
const rpPlayBtn = document.querySelector('#rp-play');
const rpStepBtn = document.querySelector('#rp-step');
const rpRestartBtn = document.querySelector('#rp-restart');
const rpExitBtn = document.querySelector('#rp-exit');
const rpFillEl = document.querySelector('#rp-progress-fill');
const rpTextEl = document.querySelector('#rp-progress-text');
const fileInput = document.querySelector('#replay-file');

const btnUndo = document.querySelector('#btn-undo');
const btnSwap = document.querySelector('#btn-swap');
const btnReset = document.querySelector('#btn-reset');
const btnReplay = document.querySelector('#btn-replay');
const btnExport = document.querySelector('#btn-export');
const btnImport = document.querySelector('#btn-import');
const btnSwapTouch = document.querySelector('#btn-swap-touch');

const KEY_DIRS = {
  ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right',
  w: 'up', s: 'down', a: 'left', d: 'right',
  W: 'up', S: 'down', A: 'left', D: 'right',
};

const REASON_TEXT = {
  'blocked-wall': '前方是墙，走不过去。',
  'blocked-door': '门还关着：要让同一层的重量机关被压住才能通过。',
  'box-blocked-wall': '箱子前方是墙，推不动，这一步没有生效。',
  'box-blocked-door': '箱子前方是关闭的门，推不动，这一步没有生效。',
  'box-blocked-box': '箱子前方还有箱子，推不动，这一步没有生效。',
  'no-station': '脚下这一层没有交换格：要站在紫色交换格上才能发起交换。',
  'swap-conflict': '交换后会有实体撞墙或撞门，整个交换已取消，局面与回合均未改变。',
  'bad-direction': '未知方向。',
  'bad-action': '无效操作。',
  'bad-command': '无效操作。',
  'unknown-action': '无效操作。',
};

let levelIndex = 0;
let session = new GameSession(LEVELS[0]);
/** @type {'live'|'replay'} */
let mode = 'live';
let replay = null; // { data, replaySession, index, playing, timer, origin }
let facing = 'down';
let victoryTimer = null;

// 实体的平滑视觉位置（key: 'player' 或箱子 id），仅用于渲染插值。
const motion = new Map();
const fx = {
  now: 0,
  facing: 'down',
  shakeUntil: 0,
  conflictAt: -9999,
  conflicts: null,
  swapAt: -9999,
  pulseWindowId: null,
};

// --- 本地存档（只存指令序列；局面永远由引擎确定性复演恢复） -------------------

function readSaves() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? JSON.parse(raw)?.saves ?? {} : {};
  } catch {
    return {};
  }
}

function persistCommands() {
  try {
    const saves = readSaves();
    saves[session.level.id] = session.commands;
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ version: 1, saves }));
  } catch {
    // 隐私模式或存储被禁用时静默退化为本次会话内有效。
  }
}

function clearSave(levelId) {
  try {
    const saves = readSaves();
    delete saves[levelId];
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ version: 1, saves }));
  } catch {
    /* ignore */
  }
}

// --- 界面文案与 HUD ----------------------------------------------------------

function setMessage(text, kind = '') {
  messageEl.textContent = text;
  messageEl.className = kind ? `message is-${kind}` : 'message';
}

function describeFailure(result) {
  if (result.reason === 'swap-conflict' && Array.isArray(result.conflicts) && result.conflicts.length > 0) {
    const c = result.conflicts[0];
    const who = c.kind === 'player' ? '角色' : `箱子 ${c.id}`;
    const obstacle = c.reason === 'door' ? `关闭的门 ${String(c.doorId ?? '').toUpperCase()}` : '墙';
    const layerName = c.layer === 0 ? '表层' : '下层';
    return `交换已取消：${who}换层后会在${layerName}坐标(${c.x + 1},${c.y + 1})撞上${obstacle}；`
      + '按照原子规则，整次交换没有任何部分生效。';
  }
  return REASON_TEXT[result.reason] ?? `操作无效（${result.reason}）。`;
}

function updateLevelTabs() {
  document.querySelectorAll('.level-tab').forEach((tab, index) => {
    tab.classList.toggle('is-active', index === levelIndex);
  });
}

function updateHud() {
  levelNameEl.textContent = session.level.name;
  modeBadgeEl.hidden = mode !== 'replay';
  if (mode === 'replay' && replay) {
    turnInfoEl.textContent = `回放回合 ${replay.replaySession.state.turn} · ${replay.index}/${replay.total}`;
  } else {
    turnInfoEl.textContent = `回合 ${session.state.turn} · 已记录 ${session.commands.length} 步`;
  }
  btnUndo.disabled = mode === 'replay' || !session.canUndo();
  btnReplay.textContent = mode === 'replay' ? '■ 退出回放' : '▶ 回放本局';
}

function updateReplayProgress() {
  if (!replay) return;
  const ratio = replay.total > 0 ? replay.index / replay.total : 0;
  rpFillEl.style.width = `${Math.round(ratio * 100)}%`;
  rpTextEl.textContent = `${replay.index}/${replay.total}`;
}

function showVictory() {
  clearTimeout(victoryTimer);
  victoryStatsEl.textContent = `你用了 ${session.state.turn} 个回合、${session.commands.length} 条指令通关「${session.level.name}」。`
    + '可以回放整条思路，或撤销回去尝试更短的路线。';
  victoryEl.hidden = false;
}

function scheduleVictory() {
  clearTimeout(victoryTimer);
  victoryTimer = setTimeout(showVictory, 420);
}

function hideVictory() {
  clearTimeout(victoryTimer);
  victoryEl.hidden = true;
}

// --- 关卡装载 ---------------------------------------------------------------

function loadLevel(index, options = {}) {
  const { useSave = true } = options;
  exitReplay(true);
  levelIndex = index;
  const def = LEVELS[index];

  let restoredCommands = null;
  if (useSave) {
    const saved = readSaves()[def.id];
    if (Array.isArray(saved) && saved.length > 0) restoredCommands = saved;
  }
  try {
    session = new GameSession(def, restoredCommands ? { commands: restoredCommands } : {});
  } catch {
    session = new GameSession(def);
    clearSave(def.id);
  }

  mode = 'live';
  replay = null;
  facing = 'down';
  motion.clear();
  fx.conflicts = null;
  fx.swapAt = -9999;
  hideVictory();
  replayBarEl.hidden = true;
  updateLevelTabs();
  updateHud();
  setMessage(def.hint ?? '', '');
}

function handleReset() {
  exitReplay(true);
  session.reset();
  clearSave(session.level.id);
  motion.clear();
  fx.conflicts = null;
  hideVictory();
  updateHud();
  setMessage('本关已重开，行动记录已清空。', 'ok');
}

// 装载任意关卡定义（主要给浏览器自动化/冒烟使用；正常游戏只走 LEVELS）。
function loadCustom(def) {
  exitReplay(true);
  session = new GameSession(def);
  levelIndex = -1;
  mode = 'live';
  replay = null;
  facing = 'down';
  motion.clear();
  fx.conflicts = null;
  hideVictory();
  replayBarEl.hidden = true;
  document.querySelectorAll('.level-tab').forEach((tab) => tab.classList.remove('is-active'));
  updateHud();
  setMessage(def.hint ?? '', '');
}

// --- 实时操作 ---------------------------------------------------------------

function handleLabel(label) {
  if (mode === 'replay') {
    setMessage('回放正在播放：点「退出回放」回到当前局面后再操作。');
    return;
  }
  if (isWon(session.level, session.state)) {
    showVictory();
    return;
  }
  const action = label === 'swap' ? { type: 'swap' } : { type: 'move', dir: label };
  if (label !== 'swap') facing = label;

  const outcome = session.apply(action);
  if (!outcome.ok) {
    fx.shakeUntil = performance.now() + 260;
    if (outcome.reason === 'swap-conflict') {
      fx.conflictAt = performance.now();
      fx.conflicts = outcome.conflicts;
    }
    setMessage(describeFailure(outcome), 'error');
    updateHud();
    return;
  }

  fx.conflicts = null;
  if (action.type === 'swap' && outcome.result) {
    fx.swapAt = performance.now();
    fx.pulseWindowId = outcome.result.windowId;
  }
  persistCommands();
  updateHud();
  setMessage('');
  if (isWon(session.level, session.state)) scheduleVictory();
}

function handleUndo() {
  if (mode === 'replay') {
    setMessage('回放模式下不能撤销；请先退出回放。');
    return;
  }
  if (!session.canUndo()) {
    setMessage('已经回到开局，没有可撤销的回合。');
    return;
  }
  session.undo();
  persistCommands();
  motion.clear();
  fx.conflicts = null;
  hideVictory();
  updateHud();
  setMessage(`已撤销到第 ${session.state.turn} 回合之前；日志剩 ${session.commands.length} 条指令，可以从这里换一条路线继续。`, 'ok');
}

// --- 回放播放器 -------------------------------------------------------------

function startReplayController(data, origin) {
  stopReplayTimer();
  const def = LEVEL_BY_ID.get(data.levelId) ?? LEVELS[levelIndex];
  const replaySession = new GameSession(def);
  replay = {
    data,
    replaySession,
    index: 0,
    total: data.commands.length,
    playing: true,
    timer: null,
    origin,
  };
  mode = 'replay';
  motion.clear();
  hideVictory();
  replayBarEl.hidden = false;
  rpPlayBtn.textContent = '暂停';
  updateReplayProgress();
  updateHud();
  setMessage(origin === 'import'
    ? `正在播放导入的回放《${data.levelName ?? data.levelId}》，共 ${data.commands.length} 步。`
    : `回放本局 ${session.commands.length} 条指令：从开局用同一引擎复演，不依赖动画帧率。`);
  replay.timer = setInterval(replayTick, REPLAY_STEP_MS);
}

function stopReplayTimer() {
  if (replay?.timer) {
    clearInterval(replay.timer);
    replay.timer = null;
  }
}

function replayTick() {
  if (!replay || !replay.playing) return;
  if (replay.index >= replay.total) {
    finishReplay();
    return;
  }
  const command = replay.data.commands[replay.index];
  const outcome = replay.replaySession.apply(command);
  replay.index += 1;
  if (command.type === 'move') facing = command.dir;
  if (!outcome.ok) {
    replay.playing = false;
    stopReplayTimer();
    rpPlayBtn.textContent = '重播';
    updateReplayProgress();
    updateHud();
    setMessage(`回放分歧：第 ${replay.index} 条指令无法执行（${describeFailure(outcome)}），回放已停止。`, 'error');
    return;
  }
  if (command.type === 'swap' && outcome.result) {
    fx.swapAt = performance.now();
    fx.pulseWindowId = outcome.result.windowId;
  }
  updateReplayProgress();
  updateHud();
  if (replay.index >= replay.total) finishReplay();
}

function finishReplay() {
  if (!replay) return;
  replay.playing = false;
  stopReplayTimer();
  rpPlayBtn.textContent = '重播';
  const fingerprint = replay.replaySession.fingerprint();
  const expected = replay.data.summary?.fingerprint ?? null;
  const matches = expected === null ? null : fingerprint === expected;
  const won = isWon(replay.replaySession.level, replay.replaySession.state);
  updateReplayProgress();
  updateHud();
  const tail = matches === true ? '，终局指纹与导出时完全一致'
    : matches === false ? '，但终局指纹不一致（回放走出了另一局！）' : '';
  setMessage(`回放完成：${replay.total} 步${won ? '并到达出口' : ''}${tail}。`, matches === false ? 'error' : 'ok');
}

function toggleReplayPlay() {
  if (!replay) return;
  if (replay.index >= replay.total) {
    restartReplay();
    return;
  }
  replay.playing = !replay.playing;
  rpPlayBtn.textContent = replay.playing ? '暂停' : '播放';
  if (replay.playing) {
    stopReplayTimer();
    replay.timer = setInterval(replayTick, REPLAY_STEP_MS);
  } else {
    stopReplayTimer();
  }
}

function stepReplay() {
  if (!replay) return;
  replay.playing = false;
  stopReplayTimer();
  rpPlayBtn.textContent = '播放';
  if (replay.index < replay.total) replayTick();
}

function restartReplay() {
  if (!replay) return;
  const { data, origin } = replay;
  startReplayController(data, origin);
}

function exitReplay(silent = false) {
  stopReplayTimer();
  mode = 'live';
  replay = null;
  replayBarEl.hidden = true;
  motion.clear();
  updateHud();
  if (!silent) setMessage('已退出回放，回到你的当前局面（撤销与继续都作用在这条时间线上）。');
}

function startLiveReplay() {
  if (session.commands.length === 0) {
    setMessage('还没有行动记录：先走几步，或通关后再回放。');
    return;
  }
  const data = exportReplay(session);
  startReplayController(data, 'live');
}

function toggleReplayButton() {
  if (mode === 'replay') exitReplay();
  else startLiveReplay();
}

// --- 导出 / 导入 ------------------------------------------------------------

function exportDownload() {
  const data = exportReplay(session);
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = replayFileName(data);
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
  setMessage('已导出回放 JSON（只含关卡 id 与指令序列），可离线保存；用「导入回放」随时复演。', 'ok');
}

function importReplayFile(file) {
  file.text()
    .then((text) => {
      const data = parseReplay(text);
      const def = LEVEL_BY_ID.get(data.levelId);
      if (!def) {
        setMessage(`导入失败：回放属于未知关卡「${data.levelId}」。`, 'error');
        return;
      }
      levelIndex = LEVELS.indexOf(def);
      loadLevel(levelIndex, { useSave: false });
      startReplayController(data, 'import');
    })
    .catch((error) => {
      setMessage(`导入失败：${error.message}`, 'error');
    });
}

// --- 渲染循环与运动插值 ------------------------------------------------------

function updateMotion(state, dt) {
  const targets = new Map();
  targets.set('player', state.player);
  for (const box of state.boxes) targets.set(box.id, box);

  for (const [key, target] of targets) {
    let visual = motion.get(key);
    if (!visual) {
      visual = { x: target.x, y: target.y, layer: target.layer, alpha: 1 };
      motion.set(key, visual);
      continue;
    }
    if (visual.layer === target.layer) {
      const k = Math.min(1, dt * 16);
      visual.x += (target.x - visual.x) * k;
      visual.y += (target.y - visual.y) * k;
      if (Math.abs(visual.x - target.x) < 0.01) visual.x = target.x;
      if (Math.abs(visual.y - target.y) < 0.01) visual.y = target.y;
      visual.alpha += (1 - visual.alpha) * Math.min(1, dt * 12);
    } else {
      // 换层：先在旧层淡出，再在新层淡入（纯视觉，不影响逻辑状态）。
      visual.alpha -= dt * 5;
      if (visual.alpha <= 0) {
        visual.layer = target.layer;
        visual.x = target.x;
        visual.y = target.y;
        visual.alpha = 0.001;
      }
    }
  }
}

let lastFrame = performance.now();
function frame(nowMs) {
  const dt = Math.min(0.05, (nowMs - lastFrame) / 1000);
  lastFrame = nowMs;
  const viewSession = mode === 'replay' && replay ? replay.replaySession : session;
  updateMotion(viewSession.state, dt);
  fx.now = nowMs;
  fx.facing = facing;
  drawScene(canvas, {
    level: viewSession.level,
    state: viewSession.state,
    mechanisms: deriveMechanisms(viewSession.level, viewSession.state),
    motion,
    fx,
  });
  requestAnimationFrame(frame);
}

// --- 事件绑定 ---------------------------------------------------------------

window.addEventListener('keydown', (event) => {
  if (event.target instanceof HTMLInputElement) return;
  const dir = KEY_DIRS[event.key] ?? KEY_DIRS[event.key.toLowerCase()];
  if (dir) {
    event.preventDefault();
    handleLabel(dir);
    return;
  }
  if (event.key === ' ' || event.key === 'Spacebar') {
    event.preventDefault();
    handleLabel('swap');
    return;
  }
  if (event.key === 'Enter') {
    // 焦点在按钮上时交给按钮自身的 click，避免一次回车触发两次交换。
    if (document.activeElement instanceof HTMLButtonElement) return;
    event.preventDefault();
    handleLabel('swap');
    return;
  }
  if (event.key === 'z' || event.key === 'Z' || (event.ctrlKey && event.key.toLowerCase() === 'z')) {
    event.preventDefault();
    handleUndo();
    return;
  }
  if (event.key === 'u' || event.key === 'U') {
    handleUndo();
    return;
  }
  if (event.key === 'r' || event.key === 'R') {
    event.preventDefault();
    toggleReplayButton();
    return;
  }
  if (event.key === 'n' || event.key === 'N') {
    handleReset();
    return;
  }
  if (event.key === '1') loadLevel(0);
  if (event.key === '2') loadLevel(1);
  if (event.key === 'Escape') {
    if (mode === 'replay') exitReplay();
    else hideVictory();
  }
});

btnUndo.addEventListener('click', handleUndo);
btnSwap.addEventListener('click', () => handleLabel('swap'));
btnSwapTouch.addEventListener('click', () => handleLabel('swap'));
btnReset.addEventListener('click', handleReset);
btnReplay.addEventListener('click', toggleReplayButton);
btnExport.addEventListener('click', exportDownload);
btnImport.addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', () => {
  const file = fileInput.files?.[0];
  if (file) importReplayFile(file);
});

rpPlayBtn.addEventListener('click', toggleReplayPlay);
rpStepBtn.addEventListener('click', stepReplay);
rpRestartBtn.addEventListener('click', restartReplay);
rpExitBtn.addEventListener('click', () => exitReplay());

document.querySelectorAll('.level-tab').forEach((tab) => {
  tab.addEventListener('click', () => loadLevel(Number(tab.dataset.level)));
});

document.querySelectorAll('.dpad-btn').forEach((button) => {
  button.addEventListener('click', () => handleLabel(button.dataset.dir));
});

document.querySelector('#btn-victory-replay').addEventListener('click', () => {
  hideVictory();
  startLiveReplay();
});
document.querySelector('#btn-victory-next').addEventListener('click', () => {
  loadLevel(Math.min(LEVELS.length - 1, levelIndex + 1));
});
document.querySelector('#btn-victory-retry').addEventListener('click', handleReset);

// 点击按钮后移焦，避免空格再次触发按钮自身的点击。
document.addEventListener('click', (event) => {
  const button = event.target.closest?.('button');
  if (button) button.blur();
});

// 浏览器冒烟/自动化钩子（不参与游戏规则）。
window.__SLABSWAP__ = {
  LEVELS,
  handleLabel,
  handleUndo,
  loadLevel,
  loadCustom,
  startLiveReplay,
  exitReplay,
  getReplay: () => (replay
    ? { index: replay.index, total: replay.total, playing: replay.playing, origin: replay.origin }
    : null),
  getState: () => ({
    mode,
    levelId: session.level.id,
    levelIndex,
    turn: session.state.turn,
    player: { ...session.state.player },
    boxes: session.state.boxes.map((b) => ({ ...b })),
    commands: session.commands.length,
    won: isWon(session.level, session.state),
    message: messageEl.textContent,
  }),
};

loadLevel(0);
requestAnimationFrame(frame);
