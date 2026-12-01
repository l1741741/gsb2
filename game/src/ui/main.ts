/**
 * 浏览器端控制器：把纯引擎接到 Canvas、DOM 时间轴、键盘与回放播放器。
 *
 * 会话里同时维护两份数据：
 *  - game：当前实时对局（每次按键 step 推进）；
 *  - commandLog：完整追加的命令日志（含被倒走截断的旧分支命令），
 *    回放时交给 simulateFrames 纯重放，保证「同一串操作结果一致」可直接验证。
 */
import { BoardRenderer } from './canvas.js';
import { createGame, step, simulateFrames, GameRuleError } from '../engine/engine.js';
import { LEVELS } from '../engine/levels.js';
import { SOLUTIONS } from '../engine/solutions.js';
import { commandNotation, scriptText } from '../engine/timeline.js';
import type { Command, GameState, LevelDef, Pos } from '../engine/types.js';

function $<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`缺少 DOM 元素 #${id}`);
  return el as T;
}

// --- 会话状态 ----------------------------------------------------------------

let level: LevelDef = LEVELS[0]!;
let game: GameState = createGame(level);
const commandLog: Command[] = [];

const renderer = new BoardRenderer($('board') as HTMLCanvasElement);
const displays = new Map<string, Pos>();
let toastTimer: number | undefined;

interface ReplaySession {
  title: string;
  commands: readonly Command[];
  frames: GameState[];
  index: number;
  playing: boolean;
  timer: number | null;
}
let replay: ReplaySession | null = null;

function viewState(): GameState {
  return replay ? replay.frames[replay.index]! : game;
}

// --- 显示位置插值 -------------------------------------------------------------

function snapDisplays(vs: GameState): void {
  displays.clear();
  displays.set('player', { ...vs.world.player });
  for (const s of vs.world.shadows) displays.set(`shadow:${s.id}`, { ...s.pos });
}

function syncDisplays(vs: GameState, dtMs: number): void {
  const targets = new Map<string, Pos>();
  targets.set('player', vs.world.player);
  for (const s of vs.world.shadows) targets.set(`shadow:${s.id}`, s.pos);
  const k = 1 - Math.exp(-dtMs / 95);
  for (const [key, target] of targets) {
    const cur = displays.get(key);
    if (!cur) {
      displays.set(key, { x: target.x, y: target.y });
      continue;
    }
    const dx = target.x - cur.x;
    const dy = target.y - cur.y;
    if (Math.abs(dx) < 0.002 && Math.abs(dy) < 0.002) {
      cur.x = target.x;
      cur.y = target.y;
    } else {
      cur.x += dx * k;
      cur.y += dy * k;
    }
  }
}

// --- DOM 渲染 -----------------------------------------------------------------

function renderTabs(): void {
  const tabsEl = $('levelTabs');
  tabsEl.innerHTML = '';
  for (const l of LEVELS) {
    const b = document.createElement('button');
    b.className = 'level-tab';
    b.textContent = l.name;
    b.dataset.id = l.id;
    b.addEventListener('click', () => selectLevel(l.id));
    tabsEl.appendChild(b);
  }
  updateTabsActive();
}

function updateTabsActive(): void {
  $('levelTabs').querySelectorAll<HTMLButtonElement>('.level-tab').forEach((b) => {
    b.classList.toggle('active', b.dataset.id === level.id);
  });
}

function renderHud(vs: GameState): void {
  $('levelName').textContent = level.name;
  $('levelBrief').textContent = level.brief;
  $('levelHint').textContent = `玩法提示：${level.hint ?? ''}`;

  const pips = $('budgetPips');
  if (pips.childElementCount !== level.rewindBudget) {
    pips.innerHTML = '';
    for (let i = 0; i < level.rewindBudget; i += 1) {
      pips.appendChild(document.createElement('i'));
    }
  }
  Array.from(pips.children).forEach((el, i) => {
    el.classList.toggle('used', i < vs.budgetUsed);
  });
  $('budgetText').textContent = `${vs.budgetUsed}/${level.rewindBudget}`;
  $('turnText').textContent = `回合 ${vs.turn}`;

  for (const n of [1, 2, 3]) {
    const btn = document.querySelector<HTMLButtonElement>(`button[data-act="rewind${n}"]`);
    if (btn) {
      btn.disabled =
        game.status === 'won' || n > game.turn || game.budgetUsed + n > game.budgetTotal;
    }
  }
  document.querySelector<HTMLButtonElement>('button[data-act="restart"]')!.disabled = false;
}

function renderTimeline(vs: GameState): void {
  const ol = $('timeline');
  ol.innerHTML = '';
  $('timelineCount').textContent = `${vs.timeline.length} 回合`;
  for (const entry of vs.timeline) {
    const li = document.createElement('li');
    li.className = `tl-entry${entry.command.kind === 'rewind' ? ' tl-rewind' : ''}`;

    const head = document.createElement('div');
    head.className = 'tl-head';
    const turn = document.createElement('span');
    turn.className = 'tl-turn';
    turn.textContent = `T${String(entry.turn).padStart(2, '0')}`;
    const cmd = document.createElement('span');
    cmd.className = 'tl-cmd';
    cmd.textContent = commandNotation(entry.command);
    const summary = document.createElement('span');
    summary.className = 'tl-summary';
    summary.textContent = entry.summary;
    head.append(turn, cmd, summary);
    li.appendChild(head);

    if (entry.events.length > 0) {
      const ul = document.createElement('ul');
      ul.className = 'tl-events';
      for (const ev of entry.events) {
        const line = document.createElement('li');
        line.className = `ev ev-${ev.type}`;
        line.textContent = ev.message;
        ul.appendChild(line);
      }
      li.appendChild(ul);
    }
    ol.appendChild(li);
  }
  ol.scrollTop = ol.scrollHeight;
}

function renderBanner(): void {
  const banner = $('banner');
  banner.hidden = replay !== null || game.status !== 'won';
  if (!banner.hidden) {
    $('bannerTitle').textContent = `「${level.name}」完成！同一串操作可在测试与回放中复现。`;
  }
}

function renderAll(): void {
  const vs = viewState();
  renderHud(vs);
  renderTimeline(vs);
  renderBanner();
  updateReplayUi();
}

function toast(message: string, kind: 'error' | 'info' = 'error'): void {
  const t = $('toast');
  t.textContent = message;
  t.className = `toast${kind === 'info' ? ' info' : ''}`;
  t.hidden = false;
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    t.hidden = true;
  }, 3200);
}

// --- 对局操作 -----------------------------------------------------------------

function applyLive(command: Command): void {
  if (replay) exitReplay();
  try {
    game = step(game, command);
  } catch (e) {
    toast(e instanceof GameRuleError ? e.message : `操作未被引擎接受：${String(e)}`);
    return;
  }
  commandLog.push(command);
  renderAll();
}

function restart(silent = false): void {
  stopReplayTimer();
  replay = null;
  $('replayPanel').hidden = true;
  game = createGame(level);
  commandLog.length = 0;
  $('banner').hidden = true;
  $('toast').hidden = true;
  snapDisplays(game);
  renderAll();
  if (!silent) toast('已重开本关，倒走预算与时间轴清零。', 'info');
}

function selectLevel(id: string): void {
  const next = LEVELS.find((l) => l.id === id);
  if (!next) return;
  level = next;
  restart(true);
  updateTabsActive();
  resizeBoard();
}

// --- 回放 ---------------------------------------------------------------------

function startReplay(title: string, commands: readonly Command[]): void {
  if (commands.length === 0) {
    toast('还没有操作记录：先在棋盘上走几步，或点击「★ 播放参考解法」。', 'info');
    return;
  }
  stopReplayTimer();
  const frames = simulateFrames(level, commands);
  replay = { title, commands, frames, index: 0, playing: true, timer: null };
  $('replayPanel').hidden = false;
  $('rpTitle').textContent = `· ${title}`;
  const scrub = $('rpScrub') as HTMLInputElement;
  scrub.max = String(frames.length - 1);
  scrub.value = '0';
  snapDisplays(frames[0]!);
  renderAll();
  startReplayTimer();
}

function stopReplayTimer(): void {
  if (replay?.timer !== null && replay?.timer !== undefined) {
    window.clearInterval(replay.timer);
    replay.timer = null;
  }
  if (replay) replay.playing = false;
  updatePlayButton();
}

function startReplayTimer(): void {
  if (!replay) return;
  stopReplayTimer();
  replay.playing = true;
  replay.timer = window.setInterval(() => {
    if (!replay) return;
    if (replay.index >= replay.frames.length - 1) {
      pauseReplay();
      return;
    }
    replay.index += 1;
    const vs = replay.frames[replay.index]!;
    updateReplayUi();
    renderTimeline(vs);
    renderHud(vs);
    updatePlayButton();
  }, 760);
  updatePlayButton();
}

function pauseReplay(): void {
  stopReplayTimer();
  updateReplayUi();
}

function setReplayIndex(index: number): void {
  if (!replay) return;
  stopReplayTimer();
  replay.index = Math.max(0, Math.min(replay.frames.length - 1, index));
  snapDisplays(replay.frames[replay.index]!);
  renderAll();
}

function exitReplay(): void {
  stopReplayTimer();
  replay = null;
  $('replayPanel').hidden = true;
  snapDisplays(game);
  renderAll();
}

function updatePlayButton(): void {
  const btn = $('rpPlay') as HTMLButtonElement | null;
  if (btn) btn.textContent = replay?.playing ? '⏸ 暂停' : '▶ 播放';
}

function updateReplayUi(): void {
  if (!replay) return;
  const scrub = $('rpScrub') as HTMLInputElement;
  scrub.value = String(replay.index);
  const total = replay.frames.length - 1;
  const vs = replay.frames[replay.index]!;
  const cmdLabel = replay.index === 0 ? '初始局面' : commandNotation(replay.commands[replay.index - 1]!);
  $('rpMeta').textContent =
    `帧 ${replay.index}/${total}（${cmdLabel}）· ${vs.status === 'won' ? '已通关' : '进行中'} · 时间轴 ${vs.timeline.length} 回合`;
  updatePlayButton();
}

// --- 复制脚本 -----------------------------------------------------------------

async function copyScript(): Promise<void> {
  if (commandLog.length === 0) {
    toast('还没有操作序列可复制。', 'info');
    return;
  }
  const text = scriptText(commandLog);
  try {
    await navigator.clipboard.writeText(text);
    toast(`已复制操作序列：${text}`, 'info');
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
      toast(`已复制操作序列：${text}`, 'info');
    } catch {
      toast('复制失败，可直接阅读右侧时间轴。');
    }
    ta.remove();
  }
}

// --- 输入接线 -----------------------------------------------------------------

function handleAct(act: string): void {
  switch (act) {
    case 'up': applyLive({ kind: 'move', dir: 'up' }); break;
    case 'down': applyLive({ kind: 'move', dir: 'down' }); break;
    case 'left': applyLive({ kind: 'move', dir: 'left' }); break;
    case 'right': applyLive({ kind: 'move', dir: 'right' }); break;
    case 'wait': applyLive({ kind: 'wait' }); break;
    case 'rewind1': applyLive({ kind: 'rewind', steps: 1 }); break;
    case 'rewind2': applyLive({ kind: 'rewind', steps: 2 }); break;
    case 'rewind3': applyLive({ kind: 'rewind', steps: 3 }); break;
    case 'restart': restart(); break;
    case 'replay': startReplay(`我的操作（${commandLog.length} 条命令）`, commandLog); break;
    case 'solution': startReplay(`参考解法：${level.name}`, SOLUTIONS[level.id] ?? []); break;
    case 'copy': void copyScript(); break;
    default: break;
  }
}

document.addEventListener('click', (e) => {
  const btn = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>('button[data-act]');
  if (!btn) return;
  handleAct(btn.dataset.act ?? '');
  // 点击后移除焦点，避免 Space 同时触发按钮原生点击与全局等待键。
  btn.blur();
});

$('bannerRestart').addEventListener('click', () => restart());
$('bannerReplay').addEventListener('click', () =>
  startReplay(`本局操作回放（${commandLog.length} 条命令）`, commandLog),
);
$('rpFirst').addEventListener('click', () => setReplayIndex(0));
$('rpPrev').addEventListener('click', () => replay && setReplayIndex(replay.index - 1));
$('rpNext').addEventListener('click', () => replay && setReplayIndex(replay.index + 1));
$('rpExit').addEventListener('click', () => exitReplay());
$('rpPlay').addEventListener('click', () => {
  if (!replay) return;
  if (replay.playing) pauseReplay();
  else {
    if (replay.index >= replay.frames.length - 1) replay.index = 0;
    snapDisplays(replay.frames[replay.index]!);
    startReplayTimer();
  }
});
$('rpScrub').addEventListener('input', (e) => {
  const value = Number((e.target as HTMLInputElement).value);
  setReplayIndex(value);
});

const KEY_COMMANDS: Record<string, Command> = {
  ArrowUp: { kind: 'move', dir: 'up' },
  ArrowDown: { kind: 'move', dir: 'down' },
  ArrowLeft: { kind: 'move', dir: 'left' },
  ArrowRight: { kind: 'move', dir: 'right' },
  w: { kind: 'move', dir: 'up' },
  W: { kind: 'move', dir: 'up' },
  s: { kind: 'move', dir: 'down' },
  S: { kind: 'move', dir: 'down' },
  a: { kind: 'move', dir: 'left' },
  A: { kind: 'move', dir: 'left' },
  d: { kind: 'move', dir: 'right' },
  D: { kind: 'move', dir: 'right' },
  ' ': { kind: 'wait' },
  r: { kind: 'rewind', steps: 1 },
  R: { kind: 'rewind', steps: 1 },
  '1': { kind: 'rewind', steps: 1 },
  '2': { kind: 'rewind', steps: 2 },
  '3': { kind: 'rewind', steps: 3 },
};

window.addEventListener('keydown', (e) => {
  const target = e.target as HTMLElement | null;
  const tag = target?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
  if (e.key === 'n' || e.key === 'N') {
    e.preventDefault();
    restart();
    return;
  }
  const cmd = KEY_COMMANDS[e.key];
  if (!cmd) return;
  if (e.key.startsWith('Arrow') || e.key === ' ') e.preventDefault();
  applyLive(cmd);
});

// --- 画布尺寸与主循环 ----------------------------------------------------------

function resizeBoard(): void {
  const wrap = $('canvasWrap');
  const availableWidth = Math.max(280, wrap.clientWidth - 24);
  const availableHeight = Math.max(220, Math.round(window.innerHeight * 0.62));
  renderer.setLevel(level, availableWidth, availableHeight);
}

const resizeObserver = new ResizeObserver(() => resizeBoard());
resizeObserver.observe($('canvasWrap'));
window.addEventListener('resize', resizeBoard);

renderTabs();
resizeBoard();
snapDisplays(game);
renderAll();

let lastNow = performance.now();
function loop(now: number): void {
  const dt = Math.min(64, now - lastNow);
  lastNow = now;
  const vs = viewState();
  syncDisplays(vs, dt);
  renderer.draw(vs, displays, now);
  requestAnimationFrame(loop);
}
requestAnimationFrame(loop);
