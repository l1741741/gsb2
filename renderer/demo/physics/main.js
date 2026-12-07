import { scenarioById, scenarios } from './generated/scenarios.js';
import { runScenario } from './generated/simulate.js';

const STAGE = { width: 960, height: 560 };
const COLORS = {
  sky: '#0b1a26',
  grid: '#132a3a',
  text: '#dfe9f2',
  muted: '#8ea4b6',
  body: '#f2c14e',
  bodyEdge: '#1a1205',
  platform: '#3f6b8a',
  platformEdge: '#7fb3d6',
  platformMoving: '#8a5f3f',
  platformMovingEdge: '#e5b06a',
  dropped: '#5a3b3b',
  contact: '#4fd2a0',
  velocity: '#6db6ff',
  past: '#1c3a3f',
  trail: 'rgba(79, 210, 160, 0.35)',
  eventMarker: '#f0b45c',
};

const canvas = document.querySelector('#scene');
const context = canvas.getContext('2d');

const ui = {
  scenarioButtons: document.querySelector('#scenario-buttons'),
  note: document.querySelector('#scenario-note'),
  dtLabel: document.querySelector('#dt-label'),
  scrub: document.querySelector('#scrub'),
  stepLabel: document.querySelector('#step-label'),
  play: document.querySelector('#play'),
  prev: document.querySelector('#prev'),
  next: document.querySelector('#next'),
  rewind: document.querySelector('#rewind'),
  advance: document.querySelector('#advance'),
  pos: document.querySelector('#read-pos'),
  vel: document.querySelector('#read-vel'),
  ground: document.querySelector('#read-ground'),
  contact: document.querySelector('#read-contact'),
  input: document.querySelector('#read-input'),
  platformBody: document.querySelector('#platform-body'),
  events: document.querySelector('#event-body'),
  replayIndex: document.querySelector('#replay-index'),
  replay: document.querySelector('#replay'),
  replayStatus: document.querySelector('#replay-status'),
};

let activeScenarioId = scenarios[0].id;
let simulation = null;
let cursor = 0;
let playing = false;
let playHandle = null;

function buildScenarioButtons() {
  ui.scenarioButtons.replaceChildren();
  for (const scenario of scenarios) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = scenario.title;
    button.dataset.scenario = scenario.id;
    button.setAttribute('aria-pressed', String(scenario.id === activeScenarioId));
    button.addEventListener('click', () => {
      activeScenarioId = scenario.id;
      loadScenario();
    });
    ui.scenarioButtons.append(button);
  }
}

function syncScenarioButtons() {
  for (const button of ui.scenarioButtons.querySelectorAll('button')) {
    button.setAttribute('aria-pressed', String(button.dataset.scenario === activeScenarioId));
  }
}

function loadScenario() {
  const scenario = scenarioById(activeScenarioId);
  simulation = runScenario(scenario);
  cursor = 0;
  ui.replayIndex.max = String(simulation.totalSteps);
  ui.replayIndex.value = '0';
  ui.replayStatus.textContent = '';
  ui.scrub.max = String(simulation.totalSteps);
  ui.note.replaceChildren();
  const badges = [
    ['固定步长', `${scenario.config.fixedStep.toFixed(4)} s`],
    ['重力', `${scenario.config.gravity}`],
    ['角色', `${scenario.body.width}×${scenario.body.height}`],
    ['平台', String(scenario.platforms.length)],
  ];
  for (const [label, value] of badges) {
    const span = document.createElement('span');
    span.className = 'badge';
    span.textContent = `${label} ${value}`;
    ui.note.append(span);
  }
  const description = document.createElement('div');
  description.textContent = scenario.description;
  ui.note.append(description);
  syncScenarioButtons();
  renderEventTable();
  renderFrame();
  syncControls();
}

function eventLabel(event) {
  if (event.type === 'leave') return event.reason === 'jumped' ? '起跳离开' : '走出边缘';
  if (event.type === 'drop') return '主动下穿';
  if (event.type === 'drop-end') return '下穿结束';
  if (event.type === 'pass-up') return '由下往上穿过';
  return '落台';
}

function renderEventTable() {
  ui.events.replaceChildren();
  if (!simulation) return;
  for (const event of simulation.events) {
    const row = document.createElement('tr');
    row.dataset.step = String(event.step);
    const cells = [
      `#${event.step}`,
      eventLabel(event),
      event.platformId ?? '—',
      event.time.toFixed(4),
      event.x.toFixed(2),
      event.y.toFixed(2),
    ];
    for (const [index, value] of cells.entries()) {
      const cell = document.createElement('td');
      cell.textContent = value;
      if (index === 1) cell.className = `event-type type-${event.type}`;
      row.append(cell);
    }
    ui.events.append(row);
  }
  highlightEvents();
}

function highlightEvents() {
  for (const row of ui.events.querySelectorAll('tr')) {
    const step = Number(row.dataset.step);
    row.classList.toggle('active', step === cursor);
  }
}

function syncControls() {
  if (!simulation) return;
  ui.scrub.max = String(simulation.totalSteps);
  ui.scrub.value = String(cursor);
  const time = cursor / simulation.fixedStep === 0 ? 0 : cursor * simulation.fixedStep;
  ui.stepLabel.textContent = `step ${cursor} / ${simulation.totalSteps} · t ${time.toFixed(4)} s`;
  ui.play.textContent = playing ? '⏸ 暂停' : '▶ 播放';
  ui.prev.disabled = cursor <= 0;
  ui.next.disabled = cursor >= simulation.totalSteps;
  ui.rewind.disabled = cursor <= 0;
  ui.advance.disabled = cursor >= simulation.totalSteps;
}

function snapshotState() {
  return simulation.snapshotAt(cursor);
}

function renderFrame() {
  context.clearRect(0, 0, STAGE.width, STAGE.height);
  context.fillStyle = COLORS.sky;
  context.fillRect(0, 0, STAGE.width, STAGE.height);
  drawGrid();
  if (!simulation) return;

  const snapshot = snapshotState();
  drawTrail(snapshot.index);
  drawPlatforms(snapshot.platforms, snapshot.state);
  drawContacts(snapshot);
  drawBody(snapshot);
  drawHud(snapshot);
  updateReadouts(snapshot);
  renderPlatformTable(snapshot);
  highlightEvents();
}

function drawGrid() {
  context.strokeStyle = COLORS.grid;
  context.lineWidth = 1;
  for (let x = 0; x <= STAGE.width; x += 80) {
    context.beginPath();
    context.moveTo(x + 0.5, 0);
    context.lineTo(x + 0.5, STAGE.height);
    context.stroke();
  }
  for (let y = 0; y <= STAGE.height; y += 80) {
    context.beginPath();
    context.moveTo(0, y + 0.5);
    context.lineTo(STAGE.width, y + 0.5);
    context.stroke();
  }
}

function drawTrail(index) {
  if (index === 0) return;
  context.strokeStyle = COLORS.trail;
  context.lineWidth = 2;
  context.beginPath();
  for (let step = 0; step <= index; step += 1) {
    const state = simulation.timeline[step].state;
    const x = state.x + state.width / 2;
    const y = state.y + state.height;
    if (step === 0) context.moveTo(x, y);
    else context.lineTo(x, y);
  }
  context.stroke();
}

function drawPlatforms(platforms, bodyState) {
  for (const pose of platforms) {
    const moving = pose.segmentIndex !== null;
    const isDropped = bodyState.droppedFrom === pose.id;
    context.fillStyle = isDropped ? COLORS.dropped : moving ? COLORS.platformMoving : COLORS.platform;
    context.fillRect(pose.x, pose.y, pose.width, pose.height);
    context.strokeStyle = moving ? COLORS.platformMovingEdge : COLORS.platformEdge;
    context.lineWidth = 1.5;
    context.strokeRect(pose.x + 0.75, pose.y + 0.75, pose.width - 1.5, pose.height - 1.5);

    context.fillStyle = COLORS.text;
    context.font = '11px ui-monospace, SFMono-Regular, monospace';
    context.textBaseline = 'bottom';
    context.fillText(pose.id, pose.x + 4, pose.y - 3);

    if (moving) {
      drawArrow(pose.x + pose.width - 10, pose.y - 8, pose.vx, pose.vy);
    }
    if (isDropped) {
      context.fillStyle = COLORS.eventMarker;
      context.font = '11px ui-sans-serif, system-ui, sans-serif';
      context.fillText('下穿中', pose.x + 4, pose.y + pose.height + 12);
    }
  }
}

function drawArrow(x, y, vx, vy) {
  const length = Math.hypot(vx, vy);
  if (length < 1e-6) return;
  const scale = Math.min(18 / length, 0.1);
  const dx = vx * scale;
  const dy = vy * scale;
  context.strokeStyle = COLORS.eventMarker;
  context.lineWidth = 2;
  context.beginPath();
  context.moveTo(x, y);
  context.lineTo(x + dx, y + dy);
  context.stroke();
}

function drawContacts(snapshot) {
  const recent = simulation.events.filter((event) => event.step <= snapshot.index
    && event.step > snapshot.index - 6);
  for (const event of recent) {
    context.fillStyle = COLORS.eventMarker;
    context.beginPath();
    context.arc(event.x, event.y, 3, 0, Math.PI * 2);
    context.fill();
  }

  const contact = simulation.events.filter((event) => event.step <= snapshot.index).at(-1);
  if (!contact) return;
  context.fillStyle = COLORS.contact;
  context.beginPath();
  context.arc(contact.x, contact.y, 4, 0, Math.PI * 2);
  context.fill();
  context.font = '12px ui-monospace, SFMono-Regular, monospace';
  context.textBaseline = 'bottom';
  context.fillText(`${eventLabel(contact)} #${contact.platformId} @${contact.time.toFixed(3)}s`,
    contact.x + 8, contact.y - 4);
}

function drawBody(snapshot) {
  const state = snapshot.state;
  context.fillStyle = COLORS.body;
  context.fillRect(state.x, state.y, state.width, state.height);
  context.strokeStyle = COLORS.bodyEdge;
  context.lineWidth = 1;
  context.strokeRect(state.x + 0.5, state.y + 0.5, state.width - 1, state.height - 1);

  if (Math.hypot(state.vx, state.vy) > 1e-6) {
    context.strokeStyle = COLORS.velocity;
    context.lineWidth = 1.5;
    context.setLineDash([4, 3]);
    context.beginPath();
    const cx = state.x + state.width / 2;
    const cy = state.y + state.height / 2;
    context.moveTo(cx, cy);
    context.lineTo(cx + state.vx * 0.12, cy + state.vy * 0.12);
    context.stroke();
    context.setLineDash([]);
  }
}

function drawHud(snapshot) {
  context.fillStyle = COLORS.text;
  context.font = '12px ui-monospace, SFMono-Regular, monospace';
  context.textBaseline = 'top';
  const lines = [
    `scenario ${simulation.scenarioId}`,
    `step ${snapshot.index}/${simulation.totalSteps}  t=${snapshot.time.toFixed(4)}s`,
    `grounded ${snapshot.state.groundedOn ?? '—'}  drop ${snapshot.state.droppedFrom ?? '—'}`,
  ];
  lines.forEach((line, index) => context.fillText(line, 12, 12 + index * 16));
}

function updateReadouts(snapshot) {
  const state = snapshot.state;
  ui.pos.textContent = `x=${state.x.toFixed(2)}  y=${state.y.toFixed(2)}`;
  ui.vel.textContent = `vx=${state.vx.toFixed(2)}  vy=${state.vy.toFixed(2)}`;
  ui.ground.textContent = state.groundedOn ?? '空中';
  ui.contact.textContent = state.lastContactTime === null
    ? '—'
    : `${state.lastContactTime.toFixed(4)} s · ${state.lastContactPlatform}`;
  const input = snapshot.index === 0 ? null : simulation.timeline[snapshot.index].input;
  const parts = [];
  if (input) {
    parts.push(`moveX=${input.moveX}`);
    if (input.jump) parts.push('jump');
    if (input.drop) parts.push('drop');
  } else {
    parts.push('起点');
  }
  parts.push(`droppedFrom=${state.droppedFrom ?? '—'}`);
  ui.input.textContent = parts.join('  ');
}

function platformSegments(pose) {
  if (pose.segmentIndex === null) return '保持';
  return `#${pose.segmentIndex} ${pose.segmentStartTime.toFixed(2)}–${pose.segmentEndTime.toFixed(2)}s`;
}

function renderPlatformTable(snapshot) {
  ui.platformBody.replaceChildren();
  for (const pose of snapshot.platforms) {
    const row = document.createElement('tr');
    if (snapshot.state.groundedOn === pose.id) row.className = 'carrying';
    else if (snapshot.state.droppedFrom === pose.id) row.className = 'dropped';
    const cells = [
      pose.id,
      `${pose.x.toFixed(1)}–${(pose.x + pose.width).toFixed(1)}`,
      pose.y.toFixed(2),
      platformSegments(pose),
      `${pose.vx.toFixed(1)}, ${pose.vy.toFixed(1)}`,
    ];
    for (const value of cells) {
      const cell = document.createElement('td');
      cell.textContent = value;
      row.append(cell);
    }
    ui.platformBody.append(row);
  }
}

function setCursor(next) {
  if (!simulation) return;
  cursor = Math.max(0, Math.min(next, simulation.totalSteps));
  syncControls();
  renderFrame();
}

function startPlaying() {
  if (!simulation || playing) return;
  if (cursor >= simulation.totalSteps) cursor = 0;
  playing = true;
  syncControls();
  let last = performance.now();
  let accumulator = 0;
  const frameMs = 1000 / 60;
  const tick = (now) => {
    if (!playing) return;
    accumulator += now - last;
    last = now;
    while (accumulator >= frameMs && playing) {
      accumulator -= frameMs;
      if (cursor >= simulation.totalSteps) {
        playing = false;
        syncControls();
        break;
      }
      cursor += 1;
    }
    syncControls();
    renderFrame();
    if (playing) playHandle = requestAnimationFrame(tick);
  };
  playHandle = requestAnimationFrame(tick);
}

function stopPlaying() {
  playing = false;
  if (playHandle !== null) cancelAnimationFrame(playHandle);
  playHandle = null;
  syncControls();
}

ui.play.addEventListener('click', () => {
  if (playing) stopPlaying();
  else startPlaying();
});
ui.prev.addEventListener('click', () => { stopPlaying(); setCursor(cursor - 1); });
ui.next.addEventListener('click', () => { stopPlaying(); setCursor(cursor + 1); });
ui.rewind.addEventListener('click', () => { stopPlaying(); setCursor(cursor - 10); });
ui.advance.addEventListener('click', () => { stopPlaying(); setCursor(cursor + 10); });
ui.scrub.addEventListener('input', () => {
  // Read the new value before syncControls() writes the cursor back into it.
  const requested = Number(ui.scrub.value);
  stopPlaying();
  setCursor(requested);
});

ui.replay.addEventListener('click', () => {
  stopPlaying();
  const from = Math.max(0, Math.min(Number(ui.replayIndex.value) || 0, simulation.totalSteps));
  const replay = simulation.replayFrom(from);
  // Verify the replay against the recorded suffix before adopting it.
  const expected = simulation.events.filter((event) => event.step >= from);
  const same = JSON.stringify(expected) === JSON.stringify(replay.events);
  if (!same) {
    ui.replayStatus.textContent = '回放事件与原始轨迹不一致';
    return;
  }
  ui.replayIndex.value = String(from);
  setCursor(from);
  ui.replayStatus.textContent = `从 #${from} 重放 ${replay.events.length} 个事件，与原始轨迹一致`;
  startPlaying();
});

document.addEventListener('keydown', (event) => {
  if (event.target instanceof HTMLInputElement) return;
  if (event.key === ' ') {
    event.preventDefault();
    if (playing) stopPlaying();
    else startPlaying();
  } else if (event.key === 'ArrowRight') {
    stopPlaying();
    setCursor(cursor + 1);
  } else if (event.key === 'ArrowLeft') {
    stopPlaying();
    setCursor(cursor - 1);
  }
});

buildScenarioButtons();
loadScenario();
