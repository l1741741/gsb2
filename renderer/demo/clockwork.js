// Demo controller for the clocktower puzzle. All game decisions go through
// ClockworkGame; this file only translates pointer/keyboard input into
// discrete actions and draws the result. No gameplay logic lives here.

import { ClockworkGame, formatReading, directionLabel } from '../src/clockwork/game.js';
import { LEVELS, SOLUTIONS, CONTRADICTION } from '../src/clockwork/levels.js';
import { drawPlate, mountHitAreas } from '../src/clockwork/render.js';
import { formatDecimal } from '../src/clockwork/rational.js';

const STORAGE_KEY = 'clockwork-records-v1';
const canvas = document.querySelector('#plate');
const context = canvas.getContext('2d');
const tabs = document.querySelector('#tabs');
const banner = document.querySelector('#banner');
const dialsEl = document.querySelector('#dials');
const inventoryEl = document.querySelector('#inventory');
const shaftsEl = document.querySelector('#shafts');
const logEl = document.querySelector('#log');
const savedEl = document.querySelector('#saved');
const hintEl = document.querySelector('#interaction-hint');
const titleEl = document.querySelector('#level-title');
const briefEl = document.querySelector('#brief');
const lessonEl = document.querySelector('#lesson');
const hintListEl = document.querySelector('#hint-list');

let game = null;
let level = null;
let snapshot = null;
let selectedCogId = null;
let hoverMountId = null;
let visualCrank = 0;
let animation = null;
let replaying = false;
let records = loadRecords();
let lastTime = 0;

function loadRecords() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function persistRecords() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(records));
  } catch {
    // Private mode or storage denied: the demo still works, saving degrades.
  }
}

function selectLevel(levelId) {
  const next = LEVELS.find((item) => item.id === levelId) ?? LEVELS[0];
  level = next;
  game = new ClockworkGame(level);
  selectedCogId = null;
  hoverMountId = null;
  visualCrank = 0;
  replaying = false;
  animation = null;
  snapshot = game.snapshot();
  renderTabs();
  renderPanel();
  renderLog();
  renderSaved();
  renderCanvas();
  updateBanner();
}

function renderTabs() {
  tabs.innerHTML = '';
  for (const item of LEVELS) {
    const button = document.createElement('button');
    button.className = 'tab';
    button.setAttribute('role', 'tab');
    button.setAttribute('aria-selected', String(item.id === level.id));
    button.innerHTML = `<span class="order">${item.order}</span>${item.title}`;
    button.addEventListener('click', () => selectLevel(item.id));
    tabs.append(button);
  }
}

function renderPanel() {
  titleEl.textContent = `${level.order}. ${level.title} — ${level.subtitle ?? ''}`;
  briefEl.textContent = level.brief;
  lessonEl.textContent = level.lesson ?? '';
  hintListEl.innerHTML = '';
  for (const hint of level.hints ?? []) {
    const paragraph = document.createElement('p');
    paragraph.textContent = hint;
    hintListEl.append(paragraph);
  }
  hintListEl.parentElement.hidden = (level.hints ?? []).length === 0;
  hintListEl.parentElement.open = false;

  dialsEl.innerHTML = '';
  for (const dial of level.dials) {
    const dialState = snapshot.dials.get(dial.id);
    const card = document.createElement('div');
    const classes = ['dial'];
    if (dialState.onTarget) classes.push('on');
    if (dialState.status === 'locked') classes.push('locked');
    card.className = classes.join(' ');
    const rate = dialState.ticksPerCrank;
    const rateText = rate
      ? `${formatDecimal(rate, 3)} 格 / 曲柄圈`
      : '—';
    const direction = rate ? directionLabel(rate) : '—';
    card.innerHTML = `
      <div class="name"><span>${dial.label ?? dial.id}</span><span>周期 ${dial.period}</span></div>
      <div class="value">${formatReading(dialState.reading)}<span style="font-size:13px;color:var(--dim)"> / ${dial.target}</span></div>
      <div class="meta">
        ${dialState.status === 'driven'
          ? `${direction} · ${rateText}`
          : dialState.status === 'locked' ? '所在组件锁死' : '所在支路未啮合'}
        <br>起点 ${dial.start} · sense ${dial.sense > 0 ? '+1' : '-1'}
      </div>`;
    dialsEl.append(card);
  }

  inventoryEl.innerHTML = '';
  for (const cog of snapshot.inventory) {
    const button = document.createElement('button');
    button.className = 'cog' + (cog.mountId ? ' placed' : '');
    button.setAttribute('aria-pressed', String(selectedCogId === cog.id));
    button.innerHTML = `${cogSvg(cog.teeth)}<span>${cog.teeth} 齿</span>${cog.mountId ? `<small>在 ${mountLabel(cog.mountId)}</small>` : ''}`;
    button.addEventListener('click', () => {
      selectedCogId = selectedCogId === cog.id ? null : cog.id;
      renderPanel();
      updateHint();
    });
    inventoryEl.append(button);
  }
  updateHint();

  shaftsEl.innerHTML = '';
  for (const shaft of level.shafts) {
    const status = snapshot.shafts.get(shaft.id);
    const row = document.createElement('div');
    row.className = 'shaft-row';
    const pillClass = status.status === 'driven' ? 'good' : status.status === 'locked' ? 'bad' : 'warn';
    const pillText = status.status === 'driven' ? '带动' : status.status === 'locked' ? '锁死' : '静止';
    const ratio = status.turnsPerCrank
      ? `${formatDecimal(status.turnsPerCrank, 3)} 圈/圈`
      : '—';
    const dir = status.status === 'driven' ? (status.direction > 0 ? '↻ 顺' : '↺ 逆') : '—';
    row.innerHTML = `
      <span>${shaft.label ?? shaft.id}</span>
      <span class="dir">${dir}</span>
      <span class="ratio">${ratio}</span>
      <span class="pill ${pillClass}" style="grid-column:1/-1;justify-self:start">${pillText}</span>`;
    row.style.gridTemplateColumns = '1fr auto auto';
    shaftsEl.append(row);
  }

  document.querySelector('#undo').disabled = !snapshot.canUndo;
  document.querySelector('#reset').disabled = snapshot.crankSteps === 0 && !snapshot.canUndo;
  // The crank cannot be operated while a contradictory loop jams it.
  const jammed = snapshot.solution.crank.locked;
  for (const id of ['#crank-ccw', '#crank-cw', '#crank-3']) {
    document.querySelector(id).disabled = jammed;
  }
  updateBanner();
}

function mountLabel(mountId) {
  const mount = level.mounts.find((item) => item.id === mountId);
  return mount?.label ?? mountId;
}

function updateHint() {
  if (selectedCogId) {
    hintEl.textContent = `已选 ${cogLabel(selectedCogId)}：点击盘面上的空轮位安装；再次点击齿轮取消选择。`;
  } else {
    hintEl.textContent = '先点选一枚齿轮，再点盘面轮位安装；点已安装的齿轮可拿起或替换。';
  }
}

function cogLabel(cogId) {
  const cog = level.cogs.find((item) => item.id === cogId);
  return cog ? `${cog.teeth} 齿` : cogId;
}

function updateBanner() {
  banner.className = 'banner';
  if (!snapshot) return;
  if (snapshot.solved) {
    banner.classList.add('show', 'good');
    banner.textContent = `两只表盘在第 ${snapshot.solvedBy} 圈同时到位 —— 联动成功。`;
    return;
  }
  if (snapshot.solution.jam.length > 0) {
    banner.classList.add('show', 'bad');
    const accounted = new Set();
    const names = [];
    for (const jam of snapshot.solution.jam) {
      for (const shaftId of jam.shaftIds) {
        if (accounted.has(shaftId)) continue;
        accounted.add(shaftId);
        names.push(level.shafts.find((item) => item.id === shaftId)?.label ?? shaftId);
      }
    }
    const crankJam = snapshot.solution.crank.locked;
    banner.textContent = `闭环矛盾：${names.join(' · ')} 所在的传动环自锁，`
      + (crankJam ? '曲柄无法转动，相关表盘停用。' : '该组表盘停用（曲柄本身仍可空转）。');
    return;
  }
  const idle = [...snapshot.dials.values()].filter((dial) => dial.status === 'idle');
  if (idle.length > 0) {
    banner.classList.add('show', 'warn');
    banner.textContent = `有 ${idle.length} 只表盘所在支路尚未啮合，它们不会跟着转。`;
  }
}

function cogSvg(teeth) {
  const size = 26;
  const points = Math.max(6, Math.round(teeth / 3));
  let path = '';
  for (let index = 0; index < points * 2; index += 1) {
    const angle = (index * Math.PI) / points;
    const r = index % 2 === 0 ? 11 : 8;
    const x = size / 2 + Math.cos(angle) * r;
    const y = size / 2 + Math.sin(angle) * r;
    path += `${index === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
  }
  return `<svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" aria-hidden="true">
    <path d="${path}Z" fill="#c9a05b" stroke="#6b5222" stroke-width="1"/>
    <circle cx="13" cy="13" r="3.2" fill="#1b2630" stroke="#e8b95c" stroke-width="1"/>
  </svg>`;
}

function renderLog() {
  logEl.innerHTML = '';
  if (snapshot.history.length === 0) {
    logEl.innerHTML = '<i>还没有操作。</i>';
    return;
  }
  snapshot.history.forEach((action, index) => {
    const row = document.createElement('div');
    row.innerHTML = `<b>${index + 1}.</b> ${describeAction(action)}`;
    logEl.append(row);
  });
  logEl.scrollTop = logEl.scrollHeight;
}

function describeAction(action) {
  switch (action.type) {
    case 'place': {
      const cog = level.cogs.find((item) => item.id === action.cogId);
      return `装 ${cog?.teeth ?? '?'} 齿 → ${mountLabel(action.mountId)}`;
    }
    case 'remove':
      return `拆下 ${mountLabel(action.mountId)}`;
    case 'crank':
      return `曲柄 ${action.turns > 0 ? '顺时针' : '逆时针'} ${Math.abs(action.turns)} 圈`;
    default:
      return action.type;
  }
}

function renderSaved() {
  savedEl.innerHTML = '';
  const matching = records.filter((record) => record.levelId === level?.id);
  if (matching.length === 0) {
    savedEl.innerHTML = '<i style="color:var(--dim);font-size:12px">还没有保存的记录。</i>';
    return;
  }
  matching.slice().reverse().forEach((record) => {
    const row = document.createElement('div');
    row.className = 'saved-item';
    const label = document.createElement('div');
    label.innerHTML = `<div>${record.solved ? '✔ 已解' : '未解'} · ${record.actions.length} 步</div>
      <div class="meta">${new Date(record.savedAt).toLocaleString()} · ${record.crankSteps} 圈</div>`;
    const play = document.createElement('button');
    play.className = 'act';
    play.textContent = '重放';
    play.addEventListener('click', () => startReplay(record));
    const del = document.createElement('button');
    del.className = 'act danger';
    del.textContent = '删除';
    del.addEventListener('click', () => {
      records = records.filter((item) => item.savedAt !== record.savedAt);
      persistRecords();
      renderSaved();
    });
    const actions = document.createElement('div');
    actions.style.display = 'flex';
    actions.style.gap = '6px';
    actions.append(play, del);
    row.append(label, actions);
    savedEl.append(row);
  });
}

function renderCanvas() {
  drawPlate(context, {
    level,
    snapshot,
    visualCrank,
    selectedCogId,
    hoverMountId,
    width: canvas.width,
    height: canvas.height,
  });
}

function animationTarget() {
  return snapshot.crankSteps;
}

function startAnimation() {
  if (animation) return;
  lastTime = performance.now();
  animation = requestAnimationFrame(animate);
}

function animate(now) {
  animation = null;
  const delta = Math.min(0.05, (now - lastTime) / 1000);
  lastTime = now;
  const target = animationTarget();
  const speed = 2.6; // crank turns per second, presentation only
  const diff = target - visualCrank;
  if (Math.abs(diff) <= Math.max(0.005, speed * delta)) {
    visualCrank = target;
    renderCanvas();
    return;
  }
  visualCrank += Math.sign(diff) * speed * delta;
  renderCanvas();
  animation = requestAnimationFrame(animate);
}

function dispatch(action) {
  if (replaying) return;
  try {
    snapshot = game.dispatch(action);
  } catch (error) {
    banner.className = 'banner show bad';
    banner.textContent = error.message;
    return;
  }
  renderPanel();
  renderLog();
  startAnimation();
  updateBanner();
}

function removeCogAt(mountId) {
  dispatch({ type: 'remove', mountId });
}

function handleMountClick(mountId) {
  const mount = level.mounts.find((item) => item.id === mountId);
  if (!mount) return;
  if (mount.fixedTeeth !== undefined) return;
  const occupied = snapshot.placements.get(mountId);
  if (selectedCogId) {
    dispatch({ type: 'place', cogId: selectedCogId, mountId });
    selectedCogId = null;
    renderPanel();
    return;
  }
  if (occupied) {
    const cogId = occupied;
    removeCogAt(mountId);
    selectedCogId = cogId;
    renderPanel();
  }
}

function canvasPoint(event) {
  const rect = canvas.getBoundingClientRect();
  return {
    x: (event.clientX - rect.left) * (canvas.width / rect.width),
    y: (event.clientY - rect.top) * (canvas.height / rect.height),
  };
}

canvas.addEventListener('pointermove', (event) => {
  const point = canvasPoint(event);
  const areas = mountHitAreas(level, snapshot);
  const hit = areas.find((area) => Math.hypot(area.x - point.x, area.y - point.y) <= area.radius);
  const nextHover = hit?.mountId ?? null;
  if (nextHover !== hoverMountId) {
    hoverMountId = nextHover;
    renderCanvas();
  }
  canvas.style.cursor = hit ? 'pointer' : 'default';
});

canvas.addEventListener('pointerleave', () => {
  if (hoverMountId !== null) {
    hoverMountId = null;
    renderCanvas();
  }
});

canvas.addEventListener('pointerdown', (event) => {
  const point = canvasPoint(event);
  const areas = mountHitAreas(level, snapshot);
  const hit = areas.find((area) => Math.hypot(area.x - point.x, area.y - point.y) <= area.radius);
  if (hit) handleMountClick(hit.mountId);
});

document.querySelector('#crank-ccw').addEventListener('click', () => dispatch({ type: 'crank', turns: -1 }));
document.querySelector('#crank-cw').addEventListener('click', () => dispatch({ type: 'crank', turns: 1 }));
document.querySelector('#crank-3').addEventListener('click', () => dispatch({ type: 'crank', turns: 3 }));
document.querySelector('#undo').addEventListener('click', () => {
  if (replaying) return;
  snapshot = game.undo();
  renderPanel();
  renderLog();
  renderSaved();
  startAnimation();
  updateBanner();
});
document.querySelector('#reset').addEventListener('click', () => {
  if (replaying) return;
  snapshot = game.reset();
  selectedCogId = null;
  renderPanel();
  renderLog();
  renderSaved();
  startAnimation();
  updateBanner();
});

document.querySelector('#save').addEventListener('click', () => {
  const exported = game.exportRecord({ savedAt: new Date().toISOString() });
  records.push(exported);
  persistRecords();
  renderSaved();
});

document.querySelector('#download').addEventListener('click', () => {
  const exported = game.exportRecord({ savedAt: new Date().toISOString() });
  const blob = new Blob([JSON.stringify(exported, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `${level.id}-record.json`;
  link.click();
  URL.revokeObjectURL(url);
});

document.querySelector('#import-btn').addEventListener('click', () => {
  document.querySelector('#import-file').click();
});

document.querySelector('#import-file').addEventListener('change', async (event) => {
  const file = event.target.files?.[0];
  if (!file) return;
  try {
    const record = JSON.parse(await file.text());
    records.push(record);
    persistRecords();
    renderSaved();
    startReplay(record);
  } catch (error) {
    banner.className = 'banner show bad';
    banner.textContent = `无法读取记录：${error.message}`;
  } finally {
    event.target.value = '';
  }
});

document.querySelector('#replay').addEventListener('click', () => {
  startReplay(game.exportRecord());
});

function startReplay(record) {
  if (!record || !Array.isArray(record.actions)) return;
  if (record.levelId !== level.id) {
    banner.className = 'banner show bad';
    banner.textContent = `这份记录属于 ${record.levelId}，请先切换到对应关卡。`;
    return;
  }
  replaying = true;
  game = new ClockworkGame(level);
  snapshot = game.snapshot();
  selectedCogId = null;
  visualCrank = 0;
  renderCanvas();
  renderPanel();
  renderLog();
  renderSaved();
  const actions = record.actions.slice();
  let index = 0;
  const step = () => {
    if (index >= actions.length) {
      replaying = false;
      updateBanner();
      return;
    }
    const action = actions[index];
    index += 1;
    try {
      snapshot = game.dispatch(action);
    } catch (error) {
      replaying = false;
      banner.className = 'banner show bad';
      banner.textContent = `重放失败：${error.message}`;
      return;
    }
    renderPanel();
    renderLog();
    startAnimation();
    updateBanner();
    setTimeout(step, 380);
  };
  step();
}

window.addEventListener('keydown', (event) => {
  if (event.target instanceof HTMLInputElement) return;
  if (replaying) return;
  switch (event.key) {
    case 'ArrowRight':
      event.preventDefault();
      dispatch({ type: 'crank', turns: 1 });
      break;
    case 'ArrowLeft':
      event.preventDefault();
      dispatch({ type: 'crank', turns: -1 });
      break;
    case 'z':
    case 'Z':
      document.querySelector('#undo').click();
      break;
    case 'r':
    case 'R':
      document.querySelector('#reset').click();
      break;
    case ' ':
      event.preventDefault();
      document.querySelector('#replay').click();
      break;
    default:
      break;
  }
});

// Debug hooks used by the offline smoke test; no gameplay behavior depends on
// them.
window.__clockwork = {
  selectLevel,
  dispatch: (action) => dispatch(action),
  get snapshot() { return snapshot; },
  get records() { return records; },
  solveCurrent() {
    const actions = SOLUTIONS[level.id] ?? [];
    for (const action of actions) {
      if (replaying) return;
      try { dispatch(action); } catch { /* jammed demos are intentional */ }
    }
    return snapshot;
  },
  loadContradiction() {
    const actions = CONTRADICTION[level.id] ?? [];
    for (const action of actions) dispatch(action);
    return snapshot;
  },
  get mode() { return replaying ? 'replay' : 'play'; },
};

selectLevel(LEVELS[0].id);
renderSaved();
