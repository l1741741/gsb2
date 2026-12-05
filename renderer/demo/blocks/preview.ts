/**
 * Canvas preview of the block loading lifecycle.
 *
 * The scene is driven by a manual clock: a read only settles when the page
 * advances the clock, so the delay slider really controls when each read
 * finishes. Crossing a room boundary changes the resident set; each entity id
 * is drawn at most once; edits made to entities survive unload/reload.
 */
import type { BlockSnapshot, PlacedEntity, SceneSnapshot, TimingTable } from '../../src/blocks/types.ts';
import { ROOM_HEIGHT, ROOM_WIDTH, makeHarness, type Harness } from '../scenes/three-rooms.ts';

function requireCanvas(): { canvas: HTMLCanvasElement; context: CanvasRenderingContext2D } {
  const canvas = document.querySelector<HTMLCanvasElement>('#scene');
  const context = canvas?.getContext('2d');
  if (!canvas || !context) throw new Error('canvas 2d context unavailable');
  return { canvas, context };
}

const { canvas, context } = requireCanvas();

const STATUS_COLOURS: Record<string, string> = {
  unloaded: '#4c5a67',
  loading: '#d9a441',
  ready: '#3f9d68',
  failed: '#c9504c',
};

const KIND_COLOURS: Record<string, string> = {
  chest: '#c9973f',
  door: '#7e95a8',
  torch: '#e0b34a',
  coin: '#e5d07a',
};

const ROOM_LABELS: Record<string, string> = { 'room-west': '西厅', 'room-mid': '中厅', 'room-east': '东厅' };
const ROOM_IDS = ['room-west', 'room-mid', 'room-east'] as const;

function label(id: string): string {
  return ROOM_LABELS[id] ?? id;
}

function el<T extends HTMLElement>(id: string): T {
  const node = document.querySelector<T>(`#${id}`);
  if (!node) throw new Error(`missing #${id}`);
  return node;
}

const ui = {
  time: el('hud-time'),
  focus: el('hud-focus'),
  statuses: el('hud-statuses'),
  counts: el('hud-counts'),
  state: el('hud-state'),
  failures: el('hud-failures'),
  feedback: el('feedback'),
  stepButton: el<HTMLButtonElement>('btn-step'),
  jumpButton: el<HTMLButtonElement>('btn-jump'),
  retryButton: el<HTMLButtonElement>('btn-retry'),
  reloadButton: el<HTMLButtonElement>('btn-reload'),
  resetButton: el<HTMLButtonElement>('btn-reset'),
  delayRange: el<HTMLInputElement>('delay-range'),
  delayLabel: el('delay-label'),
  focusSelect: el<HTMLSelectElement>('focus-select'),
  failToggle: el<HTMLInputElement>('fail-toggle'),
};

const WIDTH = ROOM_WIDTH * 3;
const scale = canvas.width / WIDTH;

/** Read delays derived from the slider: west is slowest, east is fastest. */
function baseTiming(delayMs: number, length = 12): TimingTable {
  const series = (factor: number) =>
    Array.from({ length }, () => ({ delayMs: Math.max(1, Math.round(delayMs * factor)) }));
  return {
    'room-west': series(1),
    'room-mid': series(0.6),
    'room-east': series(0.35),
  };
}

let timing: TimingTable = baseTiming(Number(ui.delayRange.value));

function createHarness(table: TimingTable): Harness {
  const next = makeHarness(undefined, table);
  next.moveTo(ROOM_WIDTH / 2, ROOM_HEIGHT / 2);
  return next;
}

let harness: Harness = createHarness(timing);
let feedback = '就绪。选一个房间让角色移动，再点「推进时间」让到期的读盘结算。';

function reset(): void {
  timing = baseTiming(Number(ui.delayRange.value));
  harness = createHarness(timing);
  ui.focusSelect.value = 'room-mid';
  feedback = '已重置：角色在中厅，中厅与相邻的西厅、东厅开始读取。';
  draw();
}

/** Replace the timing table so only the selected block's next read fails. */
function planFailure(blockId: string, delayMs: number): void {
  const current = harness.scene.listBlocks().find((block) => block.id === blockId);
  const nextSeq = (current?.requestSeq ?? 0) + 1;
  const configured = baseTiming(delayMs)[blockId];
  const series: { delayMs: number; fail?: boolean; reason?: string }[] = Array.isArray(configured)
    ? [...configured]
    : [{ delayMs }];
  while (series.length < nextSeq) series.push({ delayMs: Math.max(1, Math.round(delayMs * 0.6)) });
  series[nextSeq - 1] = { delayMs, fail: true, reason: '手动模拟：读盘失败' };
  timing = { ...timing, [blockId]: series };
  harness.scene.setTiming(timing);
}

function draw(): void {
  const shot = harness.snapshot();
  drawScene(shot);
  drawHud(shot);
}

function settle(ms: number, message: string): void {
  feedback = message;
  void harness.settle(ms).then(draw);
}

ui.stepButton.addEventListener('click', () => {
  settle(Number(ui.delayRange.value), '时钟推进，到期的读盘已结算。');
});

ui.jumpButton.addEventListener('click', () => {
  feedback = '把所有在途读盘一次跑完。';
  void harness.flush().then(draw);
});

ui.resetButton.addEventListener('click', () => {
  reset();
});

ui.reloadButton.addEventListener('click', () => {
  const blockId = ui.focusSelect.value;
  if (ui.failToggle.checked) planFailure(blockId, Number(ui.delayRange.value));
  try {
    harness.scene.reload(blockId);
    feedback = `重新读取 ${label(blockId)}${ui.failToggle.checked ? '（已安排一次失败）' : ''}；其他区块状态不受影响。`;
  } catch (error) {
    feedback = `无法重读：${(error as Error).message}`;
  }
  draw();
});

ui.retryButton.addEventListener('click', () => {
  const failed = harness.scene.listBlocks().filter((block) => block.status === 'failed');
  if (failed.length === 0) {
    feedback = '当前没有读取失败的区块。';
    draw();
    return;
  }
  for (const block of failed) harness.scene.reload(block.id);
  feedback = `已重试 ${failed.map((block) => label(block.id)).join('、')}；其他已加载区块的道具状态保持不变。`;
  draw();
});

ui.delayRange.addEventListener('input', () => {
  ui.delayLabel.textContent = `${ui.delayRange.value}ms`;
});

ui.focusSelect.addEventListener('change', () => {
  const id = ui.focusSelect.value;
  const bounds = harness.scene.blockBounds(id);
  harness.moveTo(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
  feedback = `角色进入${label(id)}，常驻集合改为该区及其相邻区块。`;
  draw();
});

canvas.addEventListener('click', (event) => {
  const shot = harness.snapshot();
  // Convert CSS pixels (what the mouse reports) to world units.
  const rect = canvas.getBoundingClientRect();
  const cssX = event.clientX - rect.left;
  const cssY = event.clientY - rect.top;
  const x = (cssX / rect.width) * WIDTH;
  const y = (cssY / rect.height) * ROOM_HEIGHT;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  let nearest: PlacedEntity | null = null;
  let nearestDistance = 40;
  for (const entity of shot.entities) {
    const distance = Math.hypot(entity.x - x, entity.y - y);
    if (distance < nearestDistance) {
      nearest = entity;
      nearestDistance = distance;
    }
  }
  if (!nearest) return;
  const patch = nextState(nearest);
  harness.edit(nearest.id, patch);
  feedback = `修改 ${nearest.id}：${Object.entries(patch).map(([key, value]) => `${key}=${JSON.stringify(value)}`).join('，')}。卸载再加载后仍保留。`;
  draw();
});

function nextState(entity: PlacedEntity): Record<string, unknown> {
  switch (entity.kind) {
    case 'chest':
      return { open: entity.state.open !== true };
    case 'door':
      return { locked: entity.state.locked !== true };
    case 'torch':
      return { lit: entity.state.lit !== true };
    default:
      return { taken: entity.state.taken !== true };
  }
}

function drawScene(shot: SceneSnapshot): void {
  context.clearRect(0, 0, canvas.width, canvas.height);

  for (const block of shot.blocks) {
    const bounds = harness.scene.blockBounds(block.id);
    const x = bounds.x * scale;
    const y = bounds.y * scale;
    const width = bounds.width * scale;
    const height = bounds.height * scale;
    context.fillStyle = block.resident ? '#1b3a4b' : '#15232e';
    context.fillRect(x, y, width, height);
    context.fillStyle = STATUS_COLOURS[block.status] ?? '#555';
    context.fillRect(x, y, width, 12);
    context.strokeStyle = '#3d5a6c';
    context.lineWidth = 1;
    context.strokeRect(x, y, width, height);
    context.fillStyle = STATUS_COLOURS[block.status] ?? '#aaa';
    context.font = 'bold 15px ui-sans-serif, system-ui, sans-serif';
    context.fillText(`${label(block.id)} · ${statusText(block)}`, x + 14, y + 36);
    if (block.status === 'failed') {
      context.fillStyle = 'rgba(201, 80, 76, 0.28)';
      context.fillRect(x + 1, y + 13, width - 2, height - 14);
      context.fillStyle = '#ffd9d7';
      context.font = '13px ui-sans-serif, system-ui, sans-serif';
      context.fillText(`读取失败于请求 #${block.failure?.requestSeq}：${block.failure?.reason}`, x + 14, y + 60);
    }
    if (block.status === 'loading') {
      context.fillStyle = 'rgba(217, 164, 65, 0.16)';
      context.fillRect(x + 1, y + 13, width - 2, height - 14);
    }
  }

  for (const entity of shot.entities) {
    drawEntity(entity.kind, entity.x * scale, entity.y * scale, entity.state, entity.display.label as string | undefined);
  }

  const focus = shot.focus;
  context.beginPath();
  context.fillStyle = '#f0f4f8';
  context.arc(focus.x * scale, focus.y * scale, 10, 0, Math.PI * 2);
  context.fill();
  context.strokeStyle = '#12303f';
  context.lineWidth = 3;
  context.stroke();
}

function drawEntity(kind: string, x: number, y: number, state: Readonly<Record<string, unknown>>, name: string | undefined): void {
  context.save();
  context.translate(x, y);
  context.fillStyle = KIND_COLOURS[kind] ?? '#7c8c99';
  if (kind === 'chest') {
    context.fillRect(-22, -16, 44, 32);
    if (state.open === true) {
      context.save();
      context.translate(0, -16);
      context.rotate(-0.55);
      context.fillRect(0, -6, 44, 10);
      context.restore();
    }
    context.fillStyle = '#2c2317';
    context.fillRect(-4, -6, 8, 14);
  } else if (kind === 'door') {
    context.fillRect(-18, -26, 36, 52);
    context.fillStyle = state.locked === true ? '#b24a46' : '#63c68a';
    context.fillRect(-4, -4, 8, 8);
  } else if (kind === 'torch') {
    context.fillRect(-4, 4, 8, 18);
    if (state.lit === true) {
      context.beginPath();
      context.fillStyle = '#f2c35c';
      context.arc(0, 0, 9, 0, Math.PI * 2);
      context.fill();
    } else {
      context.fillRect(-3, -2, 6, 6);
    }
  } else {
    context.beginPath();
    context.fillStyle = state.taken === true ? '#5d5850' : '#e5d07a';
    context.arc(0, 0, 9, 0, Math.PI * 2);
    context.fill();
  }
  context.restore();
  if (name) {
    context.fillStyle = '#c4d4df';
    context.font = '11px ui-sans-serif, system-ui, sans-serif';
    context.fillText(name, x - 26, y + 34);
  }
}

function statusText(block: BlockSnapshot): string {
  switch (block.status) {
    case 'unloaded':
      return '已卸载';
    case 'loading':
      return '加载中…';
    case 'ready':
      return '已在场景';
    case 'failed':
      return `读取失败 (#${block.failure?.requestSeq ?? '?'})`;
  }
}

function drawHud(shot: SceneSnapshot): void {
  ui.time.textContent = `${shot.timeMs}ms`;
  ui.focus.textContent = shot.focusBlock ? label(shot.focusBlock) : '场景外';
  ui.statuses.innerHTML = shot.blocks
    .map(
      (block) =>
        `<li><span class="dot" style="background:${STATUS_COLOURS[block.status]}"></span>${label(block.id)} — ${statusText(block)}` +
        `<small>请求 #${block.requestSeq} · 引用 ${block.instances}</small></li>`,
    )
    .join('');
  ui.counts.textContent =
    `${shot.placedCount} 个实体 / ${shot.referenceCount} 条区块引用 · 共享 ${shot.sharedIds.length ? shot.sharedIds.join('、') : '无'}` +
    ` · 丢弃的过时回调 ${shot.stats.settlementsIgnored}`;
  ui.state.textContent = shot.entities.map((entity) => `${entity.id}=${JSON.stringify(entity.state)}`).join('  ');
  const failed = shot.blocks.filter((block) => block.failure);
  ui.failures.textContent = failed.length
    ? failed
        .map((block) => `${label(block.id)}：${block.failure?.reason}（请求 #${block.failure?.requestSeq}，点「重试失败区块」）`)
        .join('；')
    : '无';
  ui.feedback.textContent = feedback;
}

ui.delayLabel.textContent = `${ui.delayRange.value}ms`;
for (const id of ROOM_IDS) {
  const option = document.createElement('option');
  option.value = id;
  option.textContent = label(id);
  if (id === 'room-mid') option.selected = true;
  ui.focusSelect.append(option);
}
reset();
