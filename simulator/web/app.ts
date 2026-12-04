/**
 * 浏览器端主控：两份配置各自推演，并排展示路线时间轴、事件表与对比结果。
 * 仅依赖构建产物 dist/*.js（由 src/*.ts 擦除类型得到），无第三方包。
 */
import { simulate } from '../dist/engine.js';
import { diffResults } from '../dist/diff.js';
import { exportEventsCsv } from '../dist/export.js';
import { ConfigValidationError } from '../dist/validate.js';
import { demoConfig } from '../dist/demo-config.js';
import type { SimConfig, SimEvent, SimResult } from '../dist/types.js';

const KIND_COLORS: Record<string, string> = {
  spawn: '#46d39a',
  defer: '#f2b441',
  abandon: '#ef6a5e',
  expire: '#7aa7d6',
};
const KIND_LABELS: Record<string, string> = {
  spawn: '刷出',
  defer: '延期',
  abandon: '放弃',
  expire: '到期',
};

interface PaneState {
  id: 'A' | 'B';
  config: SimConfig;
  result: SimResult | null;
  error: string | null;
  /** canvas 上每个可点击区域对应的事件，按路线分组。 */
  hitAreas: { routeId: string; x: number; y: number; w: number; h: number; event: SimEvent }[];
}

const states: Record<'A' | 'B', PaneState> = {
  A: { id: 'A', config: structuredClone(demoConfig), result: null, error: null, hitAreas: [] },
  B: { id: 'B', config: tweakForB(structuredClone(demoConfig)), result: null, error: null, hitAreas: [] },
};

/** B 侧默认只改种子，保证首次打开就能看到“同配置、不同种子”的对照。 */
function tweakForB(config: SimConfig): SimConfig {
  config.seed = (config.seed + 101) >>> 0;
  return config;
}

function paneElement(id: 'A' | 'B'): HTMLElement {
  return document.getElementById(`pane-${id}`) as HTMLElement;
}

function runPane(id: 'A' | 'B'): void {
  const state = states[id];
  const root = paneElement(id);
  const status = root.querySelector('[data-role="status"]') as HTMLElement;
  try {
    const parsed = JSON.parse(
      (root.querySelector('[data-role="config"]') as HTMLTextAreaElement).value,
    ) as SimConfig;
    state.config = parsed;
    state.result = simulate(parsed);
    state.error = null;
    status.className = 'status ok';
    status.textContent =
      `推演完成：${state.result.events.length} 条事件，` +
      `刷出 ${state.result.stats.spawned} / 延期 ${state.result.stats.deferred} / ` +
      `放弃 ${state.result.stats.abandoned} / 到期 ${state.result.stats.expired}`;
  } catch (error) {
    state.result = null;
    if (error instanceof ConfigValidationError) {
      state.error = error.errors.map((e) => `• ${e.path}: ${e.message}`).join('\n');
    } else {
      state.error = (error as Error).message;
    }
    status.className = 'status error';
    status.textContent = state.error;
  }
  renderPane(id);
}

function renderPane(id: 'A' | 'B'): void {
  const state = states[id];
  const root = paneElement(id);
  renderStats(state, root);
  renderTimelines(state, root);
  renderEventTable(state, root);
}

function renderStats(state: PaneState, root: HTMLElement): void {
  const box = root.querySelector('[data-role="stats"]') as HTMLElement;
  if (!state.result) {
    box.innerHTML = '';
    return;
  }
  const { stats, config } = state.result;
  box.innerHTML = [
    `种子 <b>${config.seed}</b>`,
    `刷出 <b>${stats.spawned}</b>`,
    `延期 <b>${stats.deferred}</b>`,
    `放弃 <b>${stats.abandoned}</b>`,
    `到期 <b>${stats.expired}</b>`,
  ]
    .map((text) => `<span class="chip">${text}</span>`)
    .join('');
}

/**
 * 每条路线画两行：
 *   上行：刷出/延期/放弃/到期事件，圆点按节拍定位，点击查看详情；
 *   下行：占用容量比例条 + 封闭区间红色底纹。
 */
function renderTimelines(state: PaneState, root: HTMLElement): void {
  const container = root.querySelector('[data-role="timelines"]') as HTMLElement;
  container.innerHTML = '';
  state.hitAreas = [];
  if (!state.result) return;

  const config = state.config;
  const rowHeight = 34;
  const labelWidth = 70;
  const heightPerRoute = rowHeight * 2 + 34;
  const dpr = window.devicePixelRatio || 1;
  const cssWidth = container.clientWidth || 560;
  const tickWidth = Math.max(8, (cssWidth - labelWidth - 16) / config.horizon);
  const canvasWidth = labelWidth + tickWidth * config.horizon + 16;

  for (const route of config.routes) {
    const block = document.createElement('div');
    block.className = 'timeline-block';
    const title = document.createElement('h4');
    title.innerHTML =
      `<span>路线 ${route.id}</span><small>容量 ${route.capacity} · 封闭 ${
        route.closures.map((r) => `[${r.from},${r.to}]`).join(' ') || '无'
      }</small>`;
    const canvas = document.createElement('canvas');
    canvas.className = 'timeline';
    canvas.width = Math.ceil(canvasWidth * dpr);
    canvas.height = heightPerRoute * dpr;
    canvas.style.height = `${heightPerRoute}px`;
    const ctx = canvas.getContext('2d') as CanvasRenderingContext2D;
    ctx.scale(dpr, dpr);
    drawRoute(ctx, state, route.id, labelWidth, tickWidth, rowHeight, heightPerRoute);
    canvas.addEventListener('click', (event) => {
      const rect = canvas.getBoundingClientRect();
      const x = event.clientX - rect.left;
      const y = event.clientY - rect.top;
      const hit = state.hitAreas.find(
        (area) => area.routeId === route.id
          && x >= area.x && x <= area.x + area.w
          && y >= area.y && y <= area.y + area.h,
      );
      if (hit) openDetail(state, hit.event);
    });
    block.append(title, canvas);
    container.append(block);
  }
}

function drawRoute(
  ctx: CanvasRenderingContext2D,
  state: PaneState,
  routeId: string,
  labelWidth: number,
  tickWidth: number,
  rowHeight: number,
  heightPerRoute: number,
): void {
  const { config, result } = state;
  if (!result) return;
  const xOf = (tick: number): number => labelWidth + tick * tickWidth + tickWidth / 2;

  ctx.fillStyle = '#e6eef5';
  ctx.font = '12px ui-sans-serif, system-ui';
  ctx.fillText(routeId, 8, 20);
  ctx.fillStyle = '#93a7b8';
  ctx.font = '10px ui-sans-serif, system-ui';
  ctx.fillText('事件', 8, 12);
  ctx.fillText('占用', 8, rowHeight + 22);

  // 节拍刻度。
  ctx.strokeStyle = '#223544';
  ctx.lineWidth = 1;
  for (let tick = 0; tick <= config.horizon; tick += 1) {
    const x = labelWidth + tick * tickWidth;
    ctx.beginPath();
    ctx.moveTo(x, 18);
    ctx.lineTo(x, heightPerRoute - 8);
    ctx.stroke();
    if (tick % Math.max(1, Math.floor(config.horizon / 20)) === 0) {
      ctx.fillStyle = '#60788a';
      ctx.fillText(String(tick), x + 1, heightPerRoute - 1);
    }
  }

  // 封闭区间底纹（两行都画）。
  const route = config.routes.find((r) => r.id === routeId);
  for (const range of route?.closures ?? []) {
    const x = labelWidth + range.from * tickWidth;
    const width = (range.to - range.from + 1) * tickWidth;
    ctx.fillStyle = 'rgba(239,106,94,0.16)';
    ctx.fillRect(x, 16, width, heightPerRoute - 26);
    ctx.strokeStyle = 'rgba(239,106,94,0.6)';
    ctx.strokeRect(x, 16, width, heightPerRoute - 26);
  }

  // 事件圆点。同节拍多个事件纵向轻微错开，避免完全重叠。
  const eventsOnRoute = result.events.filter((event) => event.routeId === routeId);
  const perTick = new Map<number, SimEvent[]>();
  for (const event of eventsOnRoute) {
    const list = perTick.get(event.tick) ?? [];
    list.push(event);
    perTick.set(event.tick, list);
  }
  for (const [tick, events] of perTick) {
    events.forEach((event, index) => {
      const cx = xOf(tick);
      const cy = 26 + index * 7;
      ctx.fillStyle = KIND_COLORS[event.kind];
      ctx.beginPath();
      ctx.arc(cx, cy, 4.2, 0, Math.PI * 2);
      ctx.fill();
      state.hitAreas.push({
        routeId,
        x: cx - 7,
        y: cy - 7,
        w: 14,
        h: 14,
        event,
      });
    });
  }

  // 下行：每节拍占用比例条（采样在刷怪处理之后）。
  const barTop = rowHeight + 8;
  const barHeight = 14;
  for (const sample of result.occupancy.filter((o) => o.routeId === routeId)) {
    const x = labelWidth + sample.tick * tickWidth + 1;
    const width = Math.max(1, tickWidth - 2);
    const ratio = sample.capacity === 0 ? 0 : sample.usedCapacity / sample.capacity;
    ctx.fillStyle = '#162635';
    ctx.fillRect(x, barTop, width, barHeight);
    ctx.fillStyle = ratio >= 1 ? '#ef6a5e' : '#3b6ea8';
    ctx.fillRect(x, barTop, width, barHeight * Math.min(1, ratio));
  }
}

function renderEventTable(state: PaneState, root: HTMLElement): void {
  const tbody = root.querySelector('[data-role="rows"]') as HTMLElement;
  tbody.innerHTML = '';
  if (!state.result) return;
  const ordered = [...state.result.events].sort((a, b) => a.tick - b.tick || a.seq - b.seq);
  for (const event of ordered) {
    const tr = document.createElement('tr');
    tr.className = 'event-row';
    tr.dataset.seq = String(event.seq);
    tr.innerHTML = `
      <td>${event.seq}</td>
      <td>${event.tick}</td>
      <td class="kind kind-${event.kind}">${KIND_LABELS[event.kind]}</td>
      <td>${event.routeId}</td>
      <td>${event.windowId || '—'}</td>
      <td>${event.candidateId ?? '—'}</td>
      <td>${event.plannedTick}</td>
      <td>${event.deferCount}</td>
      <td>${event.reason ? `${event.reason.code}` : '—'}</td>`;
    tr.addEventListener('click', () => openDetail(state, event));
    tbody.append(tr);
  }
}

function openDetail(state: PaneState, event: SimEvent): void {
  const panel = document.getElementById('detail') as HTMLElement;
  const body = document.getElementById('detail-body') as HTMLElement;
  const enemyLines = event.enemies.length === 0
    ? '<dd>（延期/放弃时尚未选定候选，无实例）</dd>'
    : event.enemies
        .map((e) => `#${e.instanceId} ${e.typeId} · 容量 ${e.capacity} · 刷出 ${e.spawnTick} → 到期 ${e.expireTick}`)
        .map((line) => `<dd>${line}</dd>`)
        .join('');
  const limitRows = event.limits.length === 0
    ? '<dd>—</dd>'
    : event.limits
        .map((l) => `<dd class="${l.ok ? '' : 'kind-abandon'}">${l.scope}: 已用 ${l.used} + 需求 ${l.required} / 上限 ${l.limit} ${l.ok ? '✓' : '✗'}</dd>`)
        .join('');
  body.innerHTML = `
    <dl>
      <dt>事件序号 / 类型</dt><dd>#${event.seq} · ${KIND_LABELS[event.kind]}（${event.kind}）</dd>
      <dt>发生节拍</dt><dd>${event.tick}</dd>
      <dt>原计划节拍</dt><dd>${event.plannedTick}（已延期 ${event.deferCount} 次）</dd>
      <dt>路线 / 时段 / 候选</dt><dd>${event.routeId} / ${event.windowId || '—'} / ${event.candidateId ?? '—'}</dd>
      <dt>敌人实例</dt>${enemyLines}
      <dt>当时的限制快照</dt>${limitRows}
      <dt>原因</dt><dd>${event.reason ? `<pre>${event.reason.code}\n${event.reason.message}</pre>` : '—'}</dd>
      <dt>原始事件 JSON</dt><dd><pre>${JSON.stringify(event, null, 2)}</pre></dd>
    </dl>`;
  panel.hidden = false;
}

function exportCsv(id: 'A' | 'B'): void {
  const state = states[id];
  if (!state.result) {
    alert(`结果 ${id} 尚未推演`);
    return;
  }
  const blob = new Blob([exportEventsCsv(state.result)], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `spawn-events-${id}.csv`;
  anchor.click();
  URL.revokeObjectURL(url);
}

function runDiff(): void {
  const banner = document.getElementById('diff-banner') as HTMLElement;
  banner.hidden = false;
  if (!states.A.result || !states.B.result) {
    banner.className = 'banner diff-found';
    banner.textContent = '请先推演两份结果';
    return;
  }
  const diff = diffResults(states.A.result, states.B.result);
  banner.className = `banner ${diff.firstDifferenceIndex >= 0 ? 'diff-found' : 'same'}`;
  banner.textContent = diff.message;
  for (const paneId of ['A', 'B'] as const) {
    paneElement(paneId).querySelectorAll('tr.event-row').forEach((row) => {
      row.classList.toggle(
        'marked',
        diff.firstDifferenceIndex >= 0 && Number((row as HTMLElement).dataset.seq) === diff.firstDifferenceIndex,
      );
    });
  }
  if (diff.firstDifferenceIndex >= 0) {
    const marked = paneElement('A').querySelector('tr.marked');
    marked?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }
}

function init(): void {
  for (const id of ['A', 'B'] as const) {
    const root = paneElement(id);
    (root.querySelector('[data-role="config"]') as HTMLTextAreaElement).value =
      JSON.stringify(states[id].config, null, 2);
  }
  document.getElementById('run-all')?.addEventListener('click', () => {
    runPane('A');
    runPane('B');
  });
  document.getElementById('diff-btn')?.addEventListener('click', runDiff);
  document.getElementById('detail-close')?.addEventListener('click', () => {
    (document.getElementById('detail') as HTMLElement).hidden = true;
  });
  document.querySelectorAll<HTMLButtonElement>('button[data-action]').forEach((button) => {
    button.addEventListener('click', () => {
      const paneId = button.dataset.pane as 'A' | 'B';
      if (button.dataset.action === 'run') runPane(paneId);
      if (button.dataset.action === 'export') exportCsv(paneId);
    });
  });
  // 首次加载直接给出两份对照结果。
  runPane('A');
  runPane('B');
}

init();
