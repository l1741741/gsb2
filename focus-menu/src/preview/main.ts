import { Replay, describeReason, stepDigest } from '../recording.ts';
import type { CandidateScore, InputEvent, RecordingJson, RestoreCandidateScore, StepResult } from '../types.ts';

interface RecordingEntry {
  readonly id: string;
  readonly label: string;
  readonly url: string;
}

const RECORDINGS: readonly RecordingEntry[] = [
  {
    id: 'scenario-a',
    label: 'A · 最后一行 → 确认层 → 删除 → 返回 → 横移',
    url: '../data/scenario-a.json',
  },
  {
    id: 'scenario-b',
    label: 'B · 覆盖目标已禁用 → 退路选择',
    url: '../data/scenario-b.json',
  },
];

/** Resolved against the page, i.e. focus-menu/preview/index.html. */
function recordingUrl(path: string): URL {
  return new URL(path, document.baseURI);
}

const KEY_LABELS: Readonly<Record<string, string>> = {
  up: '↑ 上',
  down: '↓ 下',
  left: '← 左',
  right: '→ 右',
  accept: 'Ⓐ 确认',
  back: 'Ⓑ 返回',
};

function must<T extends HTMLElement>(selector: string, ctor: new () => T): T {
  const element = document.querySelector(selector);
  if (!(element instanceof ctor)) throw new Error(`preview element ${selector} is missing`);
  return element;
}

const ui = {
  recording: must('#recording', HTMLSelectElement),
  recordingNote: must('#recording-note', HTMLDivElement),
  prev: must('#prev', HTMLButtonElement),
  next: must('#next', HTMLButtonElement),
  play: must('#play', HTMLButtonElement),
  reset: must('#reset', HTMLButtonElement),
  scrub: must('#scrub', HTMLInputElement),
  stepLabel: must('#step-label', HTMLSpanElement),
  stepTotal: must('#step-total', HTMLSpanElement),
  seek: must('#seek', HTMLInputElement),
  seekGo: must('#seek-go', HTMLButtonElement),
  seekResult: must('#seek-result', HTMLDivElement),
  steps: must('#steps', HTMLDivElement),
  state: must('#state', HTMLDivElement),
  scroll: must('#scroll', HTMLDivElement),
  reason: must('#reason', HTMLDivElement),
  candidates: must('#candidates-wrap', HTMLDivElement),
  checks: must('#checks', HTMLDivElement),
};

const canvas = must('#scene', HTMLCanvasElement);

function requireContext(element: HTMLCanvasElement): CanvasRenderingContext2D {
  const ctx = element.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D is unavailable');
  return ctx;
}

const context = requireContext(canvas);

let replay: Replay | null = null;
const sources = new Map<string, RecordingJson>();
let step = 0;
let playTimer: ReturnType<typeof setInterval> | null = null;

for (const entry of RECORDINGS) {
  const option = document.createElement('option');
  option.value = entry.id;
  option.textContent = entry.label;
  ui.recording.append(option);
}

async function loadRecording(id: string): Promise<RecordingJson> {
  const cached = sources.get(id);
  if (cached) return cached;
  const entry = RECORDINGS.find((candidate) => candidate.id === id);
  if (!entry) throw new Error(`unknown recording ${id}`);
  const response = await fetch(recordingUrl(entry.url));
  if (!response.ok) throw new Error(`${entry.url}: HTTP ${response.status}`);
  const raw = (await response.json()) as RecordingJson;
  sources.set(id, raw);
  return raw;
}

async function select(id: string): Promise<void> {
  stopPlay();
  ui.recording.value = id;
  let raw: RecordingJson;
  try {
    raw = await loadRecording(id);
  } catch (error) {
    ui.recordingNote.textContent = `无法读取录制：${describeError(error)}`;
    return;
  }
  try {
    replay = new Replay(raw);
  } catch (error) {
    replay = null;
    ui.recordingNote.textContent = `录制无效：${describeError(error)}`;
    ui.steps.replaceChildren();
    return;
  }
  step = 0;
  ui.scrub.min = '0';
  ui.scrub.max = String(replay.stepCount);
  ui.scrub.value = '0';
  ui.seek.min = '0';
  ui.seek.max = String(replay.stepCount);
  ui.seek.value = '0';
  ui.stepTotal.textContent = String(replay.stepCount);
  ui.recordingNote.textContent = raw.description ?? '';
  buildStepList();
  runChecks();
  render();
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function buildStepList(): void {
  ui.steps.replaceChildren();
  if (!replay) return;
  for (let index = 0; index <= replay.stepCount; index += 1) {
    const result = replay.at(index);
    const row = document.createElement('div');
    row.className = 'step';
    row.dataset.step = String(index);

    const number = document.createElement('div');
    number.className = 'n';
    number.textContent = String(index);

    const key = document.createElement('div');
    key.className = 'k';
    key.textContent = describeEvent(result.event);

    const detail = document.createElement('div');
    detail.className = 'd';
    detail.textContent = `${result.focus?.itemId ?? '(无焦点)'} · ${firstLine(describeReason(result.reason))}`;

    row.append(number, key, detail);
    row.addEventListener('click', () => {
      stopPlay();
      stepTo(index);
    });
    ui.steps.append(row);
  }
}

function describeEvent(event: InputEvent | null): string {
  if (!event) return '初始状态';
  if (event.type === 'key') {
    return `按键 ${KEY_LABELS[event.key] ?? event.key}${event.note ? ` · ${event.note}` : ''}`;
  }
  return `布局更新 · ${event.ops.map((op) => op.op).join(' + ')}${event.note ? ` · ${event.note}` : ''}`;
}

function firstLine(text: string): string {
  return text.split('\n')[0] ?? text;
}

function stepTo(index: number): void {
  if (!replay) return;
  step = Math.min(Math.max(index, 0), replay.stepCount);
  render();
}

function render(): void {
  if (!replay) return;
  const result = replay.at(step);
  ui.scrub.value = String(step);
  ui.stepLabel.textContent = String(step);

  for (const row of Array.from(ui.steps.children)) {
    row.classList.toggle('active', Number((row as HTMLElement).dataset.step) === step);
  }
  const active = ui.steps.querySelector('.step.active');
  if (active) active.scrollIntoView({ block: 'nearest' });

  drawScene(result);
  renderState(result);
  renderScroll(result);
  renderReason(result);
}

function drawScene(result: StepResult): void {
  if (!replay) return;
  const state = replay.stateAt(step);
  const layout = state.layout;
  const offsets = new Map(result.scroll.map((entry) => [entry.groupId, entry]));
  const focusId = result.focus?.itemId ?? null;

  context.clearRect(0, 0, canvas.width, canvas.height);
  context.fillStyle = '#0b1118';
  context.fillRect(0, 0, canvas.width, canvas.height);

  for (const group of layout.groups) {
    const isOverlay = layout.overlay?.groupId === group.id;
    if (isOverlay) continue; // drawn after the dim pass
    const offset = offsets.get(group.id) ?? { x: 0, y: 0 };

    context.save();
    context.beginPath();
    context.rect(group.rect.x, group.rect.y, group.rect.width, group.rect.height);
    context.clip();
    context.fillStyle = group.visible === false
      ? 'rgba(60, 74, 88, .18)'
      : group.role === 'category' ? '#172430' : '#151f29';
    context.fillRect(group.rect.x, group.rect.y, group.rect.width, group.rect.height);
    if (group.visible === false) {
      context.fillStyle = 'rgba(224, 122, 122, .10)';
      context.fillRect(group.rect.x, group.rect.y, group.rect.width, group.rect.height);
    }

    for (const item of layout.focusables) {
      if (item.groupId !== group.id) continue;
      const rect = {
        x: group.rect.x + item.rect.x - offset.x,
        y: group.rect.y + item.rect.y - offset.y,
        width: item.rect.width,
        height: item.rect.height,
      };
      if (rect.x + rect.width < group.rect.x - 4 || rect.x > group.rect.x + group.rect.width + 4) continue;
      if (rect.y + rect.height < group.rect.y - 4 || rect.y > group.rect.y + group.rect.height + 4) continue;
      drawItem(item.id, item.label, item.visible, item.disabled, group.visible === false, rect, item.id === focusId);
    }

    context.strokeStyle = '#2b3b4a';
    context.lineWidth = 1;
    context.strokeRect(group.rect.x + 0.5, group.rect.y + 0.5, group.rect.width - 1, group.rect.height - 1);
    drawScrollBar(group.id, group.rect, group.scroll, offset);
    context.restore();

    context.fillStyle = '#5d7183';
    context.font = '11px ui-sans-serif, system-ui, sans-serif';
    context.fillText(
      `${group.id}${group.visible === false ? ' (隐藏)' : ''}${group.disabled ? ' (禁用)' : ''}`,
      group.rect.x,
      group.rect.y - 6,
    );
  }

  const overlayGroup = layout.groups.find((group) => group.id === layout.overlay?.groupId);
  if (overlayGroup && result.overlay?.open) {
    context.fillStyle = 'rgba(6, 10, 14, .58)';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = '#1b2a37';
    context.fillRect(overlayGroup.rect.x, overlayGroup.rect.y, overlayGroup.rect.width, overlayGroup.rect.height);
    for (const item of layout.focusables) {
      if (item.groupId !== overlayGroup.id) continue;
      const rect = {
        x: overlayGroup.rect.x + item.rect.x,
        y: overlayGroup.rect.y + item.rect.y,
        width: item.rect.width,
        height: item.rect.height,
      };
      drawItem(item.id, item.label, item.visible, item.disabled, false, rect, item.id === result.focus?.itemId);
    }
    context.strokeStyle = '#f2c46b';
    context.lineWidth = 2;
    context.strokeRect(overlayGroup.rect.x - 2, overlayGroup.rect.y - 2, overlayGroup.rect.width + 4, overlayGroup.rect.height + 4);
  }

  if (result.focus) {
    const pageRect = result.focus.pageRect;
    context.strokeStyle = '#7fd1a8';
    context.lineWidth = 2;
    context.strokeRect(pageRect.x, pageRect.y, pageRect.width, pageRect.height);
    context.fillStyle = 'rgba(127, 209, 168, .12)';
    context.fillRect(pageRect.x, pageRect.y, pageRect.width, pageRect.height);
  }
}

function drawItem(
  id: string,
  label: string,
  visible: boolean,
  disabled: boolean,
  groupHidden: boolean,
  rect: { x: number; y: number; width: number; height: number },
  focused: boolean,
): void {
  const hidden = !visible || groupHidden;
  context.save();
  context.globalAlpha = hidden ? 0.35 : disabled ? 0.55 : 1;
  context.fillStyle = focused ? '#2f5d49' : disabled ? '#2a3037' : '#22313d';
  context.fillRect(rect.x, rect.y, rect.width, rect.height);
  context.strokeStyle = focused ? '#7fd1a8' : disabled ? '#5a4a4a' : '#33465a';
  context.lineWidth = focused ? 2 : 1;
  if (hidden) context.setLineDash([3, 3]);
  context.strokeRect(rect.x + 1, rect.y + 1, rect.width - 2, rect.height - 2);
  context.setLineDash([]);

  context.fillStyle = hidden ? '#6c7c8b' : focused ? '#eafff4' : '#c3d3df';
  context.font = '14px ui-sans-serif, system-ui, "PingFang SC", sans-serif';
  context.textBaseline = 'top';
  context.fillText(fitLabel(label, rect.width - 12), rect.x + 6, rect.y + 6);

  if (rect.height >= 44) {
    context.fillStyle = hidden ? '#5a6a79' : '#8298aa';
    context.font = '10.5px ui-monospace, SFMono-Regular, monospace';
    context.fillText(fitLabel(id, rect.width - 12), rect.x + 6, rect.y + rect.height - 16);
  }

  if (disabled) {
    context.fillStyle = '#e07a7a';
    context.font = '10px ui-sans-serif, system-ui, sans-serif';
    context.textAlign = 'right';
    context.fillText('禁用', rect.x + rect.width - 5, rect.y + 5);
    context.textAlign = 'left';
  }
  context.restore();
}

function fitLabel(text: string, maxWidth: number): string {
  if (context.measureText(text).width <= maxWidth) return text;
  let clipped = text;
  while (clipped.length > 1 && context.measureText(`${clipped}…`).width > maxWidth) {
    clipped = clipped.slice(0, -1);
  }
  return `${clipped}…`;
}

function drawScrollBar(
  groupId: string,
  viewport: { x: number; y: number; width: number; height: number },
  scroll: { axis: 'x' | 'y' | 'both'; contentWidth: number; contentHeight: number } | null,
  offset: { x: number; y: number },
): void {
  if (!scroll) return;
  context.fillStyle = 'rgba(127, 209, 168, .35)';
  if (scroll.axis === 'x' || scroll.axis === 'both') {
    const maxX = Math.max(0, scroll.contentWidth - viewport.width);
    const barWidth = viewport.width * (viewport.width / Math.max(viewport.width, scroll.contentWidth));
    const barX = viewport.x + (maxX > 0 ? (offset.x / maxX) * (viewport.width - barWidth) : 0);
    context.fillRect(barX, viewport.y + viewport.height - 3, barWidth, 3);
  }
  if (scroll.axis === 'y' || scroll.axis === 'both') {
    const maxY = Math.max(0, scroll.contentHeight - viewport.height);
    const barHeight = viewport.height * (viewport.height / Math.max(viewport.height, scroll.contentHeight));
    const barY = viewport.y + (maxY > 0 ? (offset.y / maxY) * (viewport.height - barHeight) : 0);
    context.fillRect(viewport.x + viewport.width - 3, barY, 3, barHeight);
  }
  void groupId;
}

function renderState(result: StepResult): void {
  const total = replay?.stepCount ?? 0;
  const rows: Array<[string, string]> = [
    ['步骤', `${result.step} / ${total} @${result.at}ms`],
    ['焦点', result.focus ? `${result.focus.label} (${result.focus.itemId})` : '(无)'],
    ['所属组', result.focus?.groupId ?? '-'],
    ['页面矩形', result.focus ? fmtRect(result.focus.pageRect) : '-'],
    ['窗口内可见', result.focus ? (result.focus.visibleInViewport ? '是' : '否') : '-'],
    ['确认层', result.overlay ? `${result.overlay.id} · ${result.overlay.open ? '打开' : '关闭'}` : '无'],
    ['布局版本', String(result.layoutRevision)],
  ];
  ui.state.replaceChildren(...kvRows(rows));
  if (result.error) {
    const error = document.createElement('div');
    error.className = 'error';
    error.textContent = `错误：${result.error}`;
    ui.state.append(error);
  }
}

function renderScroll(result: StepResult): void {
  if (result.scroll.length === 0) {
    ui.scroll.replaceChildren(...kvRows([['滚动', '本布局没有滚动区']]));
    return;
  }
  const rows: Array<[string, string]> = [];
  for (const entry of result.scroll) {
    rows.push([entry.groupId, `${entry.axis} · 偏移 (${entry.x}, ${entry.y})`]);
    rows.push([
      '范围',
      `0…${entry.maxX} × 0…${entry.maxY}（内容 ${entry.contentWidth}×${entry.contentHeight} / 窗口 ${entry.viewportWidth}×${entry.viewportHeight}）`,
    ]);
  }
  ui.scroll.replaceChildren(...kvRows(rows));
}

function renderReason(result: StepResult): void {
  ui.reason.textContent = describeReason(result.reason);
  ui.candidates.replaceChildren();

  let candidates: readonly (CandidateScore | RestoreCandidateScore)[] | null = null;
  const reason = result.reason;
  if (reason.kind === 'direction') candidates = reason.candidates;
  else if (reason.kind === 'overlay-close') candidates = reason.restore.candidates;
  else if (reason.kind === 'layout-update') candidates = reason.focus.candidates;
  if (!candidates || candidates.length === 0) return;

  const table = document.createElement('table');
  table.className = 'candidates';
  const head = document.createElement('tr');
  for (const text of ['候选', '同轴', '主间距', '侧间距', '距离²', '排序键']) {
    const th = document.createElement('th');
    th.textContent = text;
    head.append(th);
  }
  table.append(head);

  const focusId = result.focus?.itemId ?? null;
  for (const candidate of candidates.slice(0, 8)) {
    const row = document.createElement('tr');
    if (candidate.itemId === focusId) row.className = 'winner';
    const directionCandidate = isDirectionCandidate(candidate) ? candidate : null;
    const cells = [
      candidate.itemId,
      directionCandidate ? (directionCandidate.aligned ? '是' : '否') : '-',
      directionCandidate ? String(directionCandidate.primary) : '-',
      directionCandidate ? String(directionCandidate.perpendicular) : '-',
      candidate.distanceSquared.toFixed(0),
      directionCandidate ? `[${directionCandidate.rank.join(', ')}]` : `#${candidate.rank}`,
    ];
    for (const text of cells) {
      const td = document.createElement('td');
      td.textContent = text;
      row.append(td);
    }
    table.append(row);
  }
  ui.candidates.append(table);
  if (candidates.length > 8) {
    const more = document.createElement('div');
    more.className = 'muted';
    more.style.fontSize = '11.5px';
    more.textContent = `另有 ${candidates.length - 8} 个候选未列出`;
    ui.candidates.append(more);
  }
}

function isDirectionCandidate(candidate: CandidateScore | RestoreCandidateScore): candidate is CandidateScore {
  return typeof candidate.rank === 'object';
}

function kvRows(rows: Array<[string, string]>): HTMLElement[] {
  const result: HTMLElement[] = [];
  for (const [key, value] of rows) {
    const k = document.createElement('div');
    k.className = 'k';
    k.textContent = key;
    const v = document.createElement('div');
    v.className = 'v';
    v.textContent = value;
    result.push(k, v);
  }
  return result;
}

function fmtRect(rect: { x: number; y: number; width: number; height: number }): string {
  return `x ${rect.x} y ${rect.y} w ${rect.width} h ${rect.height}`;
}

function runChecks(): void {
  if (!replay) return;
  ui.checks.replaceChildren();

  const mismatches: number[] = [];
  for (let index = 0; index <= replay.stepCount; index += 1) {
    const fresh = replay.replayTo(index);
    if (stepDigest(fresh.result) !== replay.digestAt(index)) mismatches.push(index);
  }
  addCheck(
    ui.checks,
    mismatches.length === 0 ? 'ok' : 'bad',
    mismatches.length === 0
      ? `跳读：0…${replay.stepCount} 每一步都与从头播放一致`
      : `跳读不一致：第 ${mismatches.join(', ')} 步`,
  );

  const raw = sources.get(ui.recording.value);
  let deterministic = '未比较';
  if (raw) {
    try {
      const copy = new Replay(JSON.parse(JSON.stringify(raw)) as RecordingJson);
      let same = copy.stepCount === replay.stepCount;
      for (let index = 0; same && index <= replay.stepCount; index += 1) {
        same = copy.digestAt(index) === replay.digestAt(index);
      }
      deterministic = same ? '一致' : '不一致';
    } catch (error) {
      deterministic = `无法重建：${describeError(error)}`;
    }
  }
  addCheck(ui.checks, deterministic === '一致' ? 'ok' : 'bad', `相同布局与按键重复构建：${deterministic}`);

  const warnings = [...replay.validation.warnings, ...replay.engine.warnings];
  addCheck(ui.checks, warnings.length === 0 ? 'ok' : 'warn', warnings.length === 0
    ? '布局告警：无'
    : `布局告警：${warnings.join('；')}`);
}

type CheckLevel = 'ok' | 'bad' | 'warn';

function addCheck(container: HTMLElement, level: CheckLevel, text: string): void {
  const row = document.createElement('div');
  row.className = 'check';
  const badge = document.createElement('span');
  badge.className = `badge ${level}`;
  badge.textContent = level === 'ok' ? '通过' : level === 'bad' ? '失败' : '注意';
  const body = document.createElement('span');
  body.textContent = text;
  row.append(badge, body);
  container.append(row);
}

function stopPlay(): void {
  if (playTimer !== null) {
    clearInterval(playTimer);
    playTimer = null;
    ui.play.textContent = '播放';
  }
}

function togglePlay(): void {
  if (!replay) return;
  if (playTimer !== null) {
    stopPlay();
    return;
  }
  if (step >= replay.stepCount) step = 0;
  ui.play.textContent = '暂停';
  playTimer = setInterval(() => {
    if (!replay || step >= replay.stepCount) {
      stopPlay();
      return;
    }
    step += 1;
    render();
  }, 900);
}

ui.recording.addEventListener('change', () => {
  void select(ui.recording.value);
});
ui.prev.addEventListener('click', () => {
  stopPlay();
  stepTo(step - 1);
});
ui.next.addEventListener('click', () => {
  stopPlay();
  stepTo(step + 1);
});
ui.reset.addEventListener('click', () => {
  stopPlay();
  stepTo(0);
});
ui.play.addEventListener('click', togglePlay);
ui.scrub.addEventListener('input', () => {
  stopPlay();
  stepTo(Number(ui.scrub.value));
});
ui.seekGo.addEventListener('click', () => {
  if (!replay) return;
  const target = Math.min(Math.max(Number(ui.seek.value) || 0, 0), replay.stepCount);
  stopPlay();
  const fresh = replay.replayTo(target);
  const same = stepDigest(fresh.result) === replay.digestAt(target);
  ui.seekResult.replaceChildren();
  addCheck(ui.seekResult, same ? 'ok' : 'bad', same
    ? `第 ${target} 步：从头播放与已录制结果一致`
    : `第 ${target} 步：从头播放与已录制结果不一致`);
  stepTo(target);
});

window.addEventListener('keydown', (event) => {
  if (event.target instanceof HTMLInputElement || event.target instanceof HTMLSelectElement) return;
  // Keyboard shortcuts move through the recording, not the simulated menu, so
  // the timeline stays exactly as recorded.
  const action = {
    ArrowLeft: () => {
      stopPlay();
      stepTo(step - 1);
    },
    ArrowRight: () => {
      stopPlay();
      stepTo(step + 1);
    },
    Enter: () => togglePlay(),
    Escape: () => {
      stopPlay();
      stepTo(0);
    },
  }[event.key];
  if (!action) return;
  event.preventDefault();
  action();
});

void select(RECORDINGS[0]?.id ?? 'scenario-a');
