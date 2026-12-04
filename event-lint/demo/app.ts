/**
 * 浏览器时间轴应用：加载报告 JSON，用 Canvas 画事件泳道，支持步进/自动播放/片段选择。
 * 纯原生 DOM + Canvas，无第三方依赖。
 */
import { ReportPlayer, CLASSIFICATION_COLORS, EFFECT_MARK, type StepView } from '../src/player.js';
import type { Report } from '../src/types.js';

const BUILTINS = ['case-a.json', 'case-b.json', 'case-c1.json', 'case-c2.json'];

const el = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const canvas = el<HTMLCanvasElement>('canvas');
const ctx = canvas.getContext('2d')!;

let player: ReportPlayer | null = null;
let report: Report | null = null;
let sliceFrom: number | null = null;
let sliceTo: number | null = null;
let timer: ReturnType<typeof setInterval> | null = null;

const builtinSelect = el<HTMLSelectElement>('builtin');
for (const name of BUILTINS) {
  const opt = document.createElement('option');
  opt.value = name;
  opt.textContent = name;
  builtinSelect.appendChild(opt);
}

el<HTMLButtonElement>('loadBuiltin').addEventListener('click', async () => {
  const name = builtinSelect.value;
  const res = await fetch(`../cases/${name}`);
  if (!res.ok) return alert(`加载失败：${name}（请用 npm run demo 起静态服务）`);
  const scenario = await res.json();
  // 浏览器里直接跑引擎，保证与 CLI 同一份核心逻辑。
  const { runSimulator } = await import('../src/engine.js');
  load(runSimulator(scenario));
});

el<HTMLInputElement>('file').addEventListener('change', async (e) => {
  const file = (e.target as HTMLInputElement).files?.[0];
  if (!file) return;
  load(JSON.parse(await file.text()) as Report);
});

const drop = el('drop');
['dragover', 'dragenter'].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add('over'); }));
['dragleave', 'drop'].forEach((t) => drop.addEventListener(t, () => drop.classList.remove('over')));
drop.addEventListener('drop', async (e) => {
  e.preventDefault();
  const file = e.dataTransfer?.files[0];
  if (file) load(JSON.parse(await file.text()) as Report);
});

function load(r: Report): void {
  report = r;
  player = new ReportPlayer(r);
  sliceFrom = null;
  sliceTo = null;
  el('app').hidden = false;
  el<HTMLInputElement>('scrub').max = String(player.length - 1);
  el('meta').textContent = `${r.scenario.animations.map((a) => a.id).join(', ')} · ${r.records.length} 条事件 · ${r.scenario.commandCount} 条指令`;
  el<HTMLInputElement>('from').value = '0';
  el<HTMLInputElement>('to').value = String(player.stops[player.stops.length - 1] ?? 0);
  renderStats();
  renderAnomalies();
  renderAllTable();
  render(player.go(0));
}

function renderStats(): void {
  if (!report) return;
  const items: Array<[string, number, string]> = [
    ['执行', report.stats.executed, 'var(--green)'],
    ['跳过', report.stats.skipped, 'var(--gray)'],
    ['重入', report.stats.reentry, 'var(--violet)'],
    ['重复', report.stats.duplicate, 'var(--red)'],
    ['结束仍开启', report.stats.rangeActiveAtEnd, report.stats.rangeActiveAtEnd ? 'var(--red)' : 'var(--blue)'],
  ];
  el('stats').innerHTML = items
    .map(([label, n, color]) => `<div class="item"><div class="num" style="color:${color}">${n}</div><div class="label">${label}</div></div>`)
    .join('');
}

function renderAnomalies(): void {
  if (!report) return;
  const panel = el('anomalyPanel');
  const list = report.anomalies;
  panel.hidden = list.length === 0;
  el('anomalies').innerHTML = list
    .map((a) => `<div class="anomaly ${a.level === 'warning' ? 'warning' : ''}"><b>[${a.level}]</b> ${a.code} — ${a.message}</div>`)
    .join('');
}

function renderAllTable(): void {
  if (!report) return;
  el('all').innerHTML = report.records
    .map(
      (r) => `<tr>
      <td>${r.seq}</td><td>${r.at.toFixed(1)}</td><td>${r.animation}</td><td>${r.eventId}</td>
      <td class="effect-${r.effect}">${EFFECT_MARK[r.effect]} ${r.effect}</td>
      <td><span class="pill ${r.classification}">${r.classification}</span></td>
      <td>${r.executed ? '✓' : '·'}</td><td>${r.owner ?? '—'}</td><td>${r.iteration}</td><td>${r.cause}</td>
      <td class="muted">${[r.action ?? '', r.note ?? ''].filter(Boolean).join(' · ')}</td></tr>`,
    )
    .join('');
}

function render(view: StepView): void {
  if (!player) return;
  el<HTMLInputElement>('scrub').value = String(player.index);
  el('clock').textContent = `t=${view.at.toFixed(1)}f (${(view.at / (report?.masterFps ?? 30)).toFixed(3)}s)`;

  el('active').innerHTML = view.active.length
    ? view.active
        .map((s) => `<div class="active-card"><div class="g">${EFFECT_MARK.enter} ${s.eventId} <span class="muted">/ ${s.group}</span></div><div class="d">动画 ${s.animation} · 自 seq=${s.enteredSeq} · 坐标 ${s.coord.toFixed(1)} · 归属 ${s.owner ?? '—'}</div></div>`)
        .join('')
    : '<span class="muted">无活跃状态</span>';

  el('recent').innerHTML = view.recent
    .map(
      (r) => `<tr><td>${r.at.toFixed(1)}</td><td>${r.eventId}</td><td class="effect-${r.effect}">${r.effect}</td><td><span class="pill ${r.classification}">${r.classification}</span></td><td>${r.cause}</td></tr>`,
    )
    .join('');

  drawTimeline(view);
}

function visibleRecords(): StepView['events'] {
  if (!report) return [];
  return report.records.filter((r) => {
    if (sliceFrom !== null && r.at < sliceFrom - 1e-9) return false;
    if (sliceTo !== null && r.at > sliceTo + 1e-9) return false;
    return true;
  });
}

function drawTimeline(view: StepView): void {
  if (!report || !player) return;
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  canvas.width = w * dpr;
  canvas.height = h * dpr;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  const records = visibleRecords();
  const times = records.map((r) => r.at);
  const stops = player.stops.filter((t) => {
    if (sliceFrom !== null && t < sliceFrom) return false;
    if (sliceTo !== null && t > sliceTo) return false;
    return true;
  });
  const minT = sliceFrom ?? Math.min(0, ...times);
  const maxT = sliceTo ?? Math.max(...player.stops, 1);
  const padX = 46;
  const span = Math.max(1e-9, maxT - minT);
  const x = (t: number): number => padX + ((t - minT) / span) * (w - padX * 2);

  // 网格 + 时间刻度。
  ctx.strokeStyle = 'rgba(148,163,184,.15)';
  ctx.fillStyle = '#94a3b8';
  ctx.font = '11px sans-serif';
  ctx.textAlign = 'center';
  const tickCount = Math.min(10, stops.length);
  for (let i = 0; i < tickCount; i += 1) {
    const t = minT + (span * i) / Math.max(1, tickCount - 1);
    const px = x(t);
    ctx.beginPath();
    ctx.moveTo(px, 10);
    ctx.lineTo(px, h - 24);
    ctx.stroke();
    ctx.fillText(`${t.toFixed(0)}`, px, h - 8);
  }

  // 每条事件一个泳道（按 eventId 去重排序）。
  const lanes = [...new Set(records.map((r) => r.eventId))];
  const laneH = Math.min(34, (h - 40) / Math.max(1, lanes.length));
  ctx.textAlign = 'left';
  lanes.forEach((eventId, li) => {
    const y = 16 + li * laneH;
    ctx.fillStyle = '#64748b';
    ctx.fillText(eventId, 4, y + 12);
    ctx.strokeStyle = 'rgba(148,163,184,.12)';
    ctx.beginPath();
    ctx.moveTo(padX, y + 18);
    ctx.lineTo(w - padX, y + 18);
    ctx.stroke();

    // 活跃区间横条：同 eventId 的 enter->exit 配对。
    let enterAt: number | null = null;
    for (const r of records.filter((q) => q.eventId === eventId)) {
      if (r.effect === 'enter' && r.executed) enterAt = r.at;
      if (r.effect === 'exit' && r.executed && enterAt !== null) {
        ctx.fillStyle = 'rgba(34,197,94,.22)';
        ctx.fillRect(x(enterAt), y + 4, Math.max(2, x(r.at) - x(enterAt)), laneH - 12);
        enterAt = null;
      }
    }

    for (const r of records.filter((q) => q.eventId === eventId)) {
      const px = x(r.at);
      ctx.fillStyle = CLASSIFICATION_COLORS[r.classification] ?? '#ccc';
      ctx.globalAlpha = r.executed ? 1 : 0.45;
      ctx.beginPath();
      ctx.arc(px, y + 10, r.effect === 'fire' ? 4.5 : 5.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.globalAlpha = 1;
      ctx.fillStyle = '#e2e8f0';
      ctx.font = '10px sans-serif';
      ctx.fillText(EFFECT_MARK[r.effect] ?? '•', px - 3, y + 4);
    }
  });

  // 当前主时钟竖线。
  const curX = x(Math.min(maxT, Math.max(minT, view.at)));
  ctx.strokeStyle = '#f8fafc';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(curX, 8);
  ctx.lineTo(curX, h - 24);
  ctx.stroke();
  ctx.lineWidth = 1;
}

el<HTMLButtonElement>('prev').addEventListener('click', () => player && render(player.prev()));
el<HTMLButtonElement>('next').addEventListener('click', () => player && render(player.next()));
el<HTMLInputElement>('scrub').addEventListener('input', (e) => {
  if (!player) return;
  render(player.go(Number((e.target as HTMLInputElement).value)));
});
el<HTMLButtonElement>('play').addEventListener('click', (e) => {
  const btn = e.target as HTMLButtonElement;
  if (timer) {
    clearInterval(timer);
    timer = null;
    btn.textContent = '▶ 自动播放';
    return;
  }
  btn.textContent = '⏸ 暂停';
  timer = setInterval(() => {
    if (!player) return;
    if (player.index >= player.length - 1) {
      clearInterval(timer!);
      timer = null;
      btn.textContent = '▶ 自动播放';
      return;
    }
    render(player.next());
  }, 600);
});
el<HTMLButtonElement>('slice').addEventListener('click', () => {
  if (!player) return;
  sliceFrom = Number(el<HTMLInputElement>('from').value);
  sliceTo = Number(el<HTMLInputElement>('to').value);
  render(player.seek(sliceFrom));
});
el<HTMLButtonElement>('reset').addEventListener('click', () => {
  sliceFrom = null;
  sliceTo = null;
  if (player) render(player.go(0));
});
window.addEventListener('resize', () => player && render(player.view()));
