/**
 * 校验器浏览器入口：
 * - 加载示例/本地关卡 JSON；
 * - 滑块修改时序参数 → 防抖 → Worker 重新校验；
 * - 用报告内同一套 input + frames 做逐步回放；
 * - 指纹不一致时明确提示“结果已过期”；
 * - 渲染结论、动作序列、被挡路段、最后可达位置与 A/B 相位对比。
 */

import { parseLevel } from '../level.js';
import { fingerprintLevel } from '../validate.js';
import { actionGlyph, formatCompare } from '../report-text.js';
import { renderScene } from './render.js';
import type { Action, LevelFile, ValidationReport } from '../types.js';

/* ------------------------------------------------------------------ */
/* DOM 辅助                                                            */
/* ------------------------------------------------------------------ */

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

const els = {
  levelSelect: $<HTMLSelectElement>('levelSelect'),
  loadFileBtn: $<HTMLButtonElement>('loadFileBtn'),
  fileInput: $<HTMLInputElement>('fileInput'),
  resetBtn: $<HTMLButtonElement>('resetBtn'),
  staleBanner: $<HTMLDivElement>('staleBanner'),
  staleFp: $<HTMLSpanElement>('staleFp'),
  errorBanner: $<HTMLDivElement>('errorBanner'),
  statusPill: $<HTMLDivElement>('statusPill'),
  canvas: $<HTMLCanvasElement>('stage'),
  tgPath: $<HTMLInputElement>('tgPath'),
  tgBlocked: $<HTMLInputElement>('tgBlocked'),
  tgReachable: $<HTMLInputElement>('tgReachable'),
  tgGrid: $<HTMLInputElement>('tgGrid'),
  btnFirst: $<HTMLButtonElement>('btnFirst'),
  btnStepBack: $<HTMLButtonElement>('btnStepBack'),
  btnPlay: $<HTMLButtonElement>('btnPlay'),
  btnStepFwd: $<HTMLButtonElement>('btnStepFwd'),
  tickRange: $<HTMLInputElement>('tickRange'),
  tickLabel: $<HTMLSpanElement>('tickLabel'),
  speedSelect: $<HTMLSelectElement>('speedSelect'),
  actionStrip: $<HTMLDivElement>('actionStrip'),
  verdictBadge: $<HTMLSpanElement>('verdictBadge'),
  fpText: $<HTMLSpanElement>('fpText'),
  summaryText: $<HTMLParagraphElement>('summaryText'),
  statsGrid: $<HTMLDivElement>('statsGrid'),
  warningList: $<HTMLUListElement>('warningList'),
  paramsPanel: $<HTMLDivElement>('paramsPanel'),
  maxNodesSelect: $<HTMLSelectElement>('maxNodesSelect'),
  cellSelect: $<HTMLSelectElement>('cellSelect'),
  routeInfo: $<HTMLDivElement>('routeInfo'),
  waitList: $<HTMLUListElement>('waitList'),
  diagBlocked: $<HTMLDivElement>('diagBlocked'),
  diagReachable: $<HTMLDivElement>('diagReachable'),
  compareRows: $<HTMLDivElement>('compareRows'),
  compareBtn: $<HTMLButtonElement>('compareBtn'),
  compareOut: $<HTMLPreElement>('compareOut'),
};

/* ------------------------------------------------------------------ */
/* 状态                                                                */
/* ------------------------------------------------------------------ */

const BUNDLED_LEVELS = [
  { id: 'wait-lift', label: '需求 6 示例：升降台 + 伸缩挡板', url: '../examples/wait-lift.json' },
];

interface WorkerReply {
  id: number;
  ok: boolean;
  report?: ValidationReport;
  error?: string;
}

let baseLevel: LevelFile | null = null;
let draft: LevelFile | null = null;
let baseReport: ValidationReport | null = null;
let report: ValidationReport | null = null;

let runId = 0;
let debounceTimer: number | undefined;
let frameIndex = 0;
let playing = false;
let playbackAcc = 0;
let lastActionHighlight = -2;
let selectedSegmentKey: string | null = null;
let currentSourceName = '';

const worker: Worker | null = (() => {
  try {
    return new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
  } catch (err) {
    showError(`无法创建校验 Worker：${(err as Error).message}。请通过 npm run serve 以 http:// 访问页面。`);
    return null;
  }
})();

worker?.addEventListener('error', (ev) => {
  setStatus('error', 'Worker 错误');
  showError(`校验 Worker 运行失败：${ev.message || '未知错误'}。若直接以 file:// 打开页面，请改用 npm run serve。`);
});

if (worker) {
  worker.onmessage = (ev: MessageEvent<WorkerReply>) => {
    const msg = ev.data;
    if (msg.id !== runId) return; // 已被更新的请求取代
    if (!msg.ok || !msg.report) {
      setStatus('error', '校验失败');
      showError(msg.error ?? '校验失败');
      return;
    }
    clearError();
    report = msg.report;
    if (baseReport === null) baseReport = report;
    frameIndex = 0;
    playing = false;
    playbackAcc = 0;
    lastActionHighlight = -2;
    selectedSegmentKey = null;
    setStatus('done', `校验完成 · ${report.stats.elapsedMs}ms`);
    renderReport();
    renderActionStrip();
    updateStale();
    updatePlayButton();
  };
}

/* ------------------------------------------------------------------ */
/* 关卡装载                                                            */
/* ------------------------------------------------------------------ */

for (const lv of BUNDLED_LEVELS) {
  const opt = document.createElement('option');
  opt.value = lv.url;
  opt.textContent = lv.label;
  els.levelSelect.appendChild(opt);
}

async function loadUrl(url: string, name: string): Promise<void> {
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const raw = await res.json();
    installLevel(parseLevel(raw), name);
  } catch (err) {
    showError(`加载关卡 ${name} 失败：${(err as Error).message}`);
  }
}

function installLevel(level: LevelFile, name: string): void {
  window.clearTimeout(debounceTimer);
  currentSourceName = name;
  baseLevel = level;
  draft = structuredClone(level);
  // 浏览器面板的搜索设置作为显式输入写入草稿，保证指纹与控件一致
  draft.search = {
    maxNodes: Number(els.maxNodesSelect.value),
    cellPx: Number(els.cellSelect.value),
    ...(draft.search?.maxTicks !== undefined ? { maxTicks: draft.search.maxTicks } : {}),
  };
  baseReport = null;
  report = null;
  frameIndex = 0;
  playing = false;
  selectedSegmentKey = null;
  els.compareOut.hidden = true;
  els.compareOut.textContent = '';
  buildParams();
  syncSearchControls();
  renderReport();
  renderActionStrip();
  scheduleValidate(true);
}

els.levelSelect.addEventListener('change', () => {
  const url = els.levelSelect.value;
  void loadUrl(url, url);
});

els.loadFileBtn.addEventListener('click', () => els.fileInput.click());
els.fileInput.addEventListener('change', () => {
  const file = els.fileInput.files?.[0];
  if (!file) return;
  file
    .text()
    .then((text) => {
      const raw = JSON.parse(text) as unknown;
      installLevel(parseLevel(raw), file.name);
    })
    .catch((err) => showError(`读取本地关卡失败：${(err as Error).message}`));
  els.fileInput.value = '';
});

els.resetBtn.addEventListener('click', () => {
  if (!baseLevel) return;
  installLevel(baseLevel, currentSourceName || '重置');
});

/* ------------------------------------------------------------------ */
/* 参数滑块                                                            */
/* ------------------------------------------------------------------ */

interface SliderSpec {
  key: string;
  label: string;
  min: number;
  max: number;
  step: number;
  value: number;
  format?: (v: number) => string;
  onInput: (v: number) => void;
}

function addSlider(spec: SliderSpec): void {
  const wrap = document.createElement('div');
  wrap.className = 'param';
  wrap.dataset.key = spec.key;
  const head = document.createElement('div');
  head.className = 'param-head';
  const label = document.createElement('span');
  label.textContent = spec.label;
  const out = document.createElement('output');
  out.textContent = spec.format ? spec.format(spec.value) : String(spec.value);
  head.append(label, out);
  const input = document.createElement('input');
  input.type = 'range';
  input.min = String(spec.min);
  input.max = String(spec.max);
  input.step = String(spec.step);
  input.value = String(spec.value);
  input.setAttribute('aria-label', spec.label);
  input.addEventListener('input', () => {
    const v = Number(input.value);
    out.textContent = spec.format ? spec.format(v) : String(v);
    spec.onInput(v);
    onDraftChanged();
  });
  wrap.append(head, input);
  els.paramsPanel.appendChild(wrap);
}

function buildParams(): void {
  els.paramsPanel.innerHTML = '';
  if (!draft) return;
  const dt = draft.tick.dt;
  const fmtSec = (v: number): string => `${v.toFixed(2)}s`;

  draft.barriers.forEach((b, bi) => {
    addSlider({
      key: `barrier:${b.id}:phase`,
      label: `挡板「${b.label ?? b.id}」相位 phase（周期 ${b.schedule.period}s）`,
      min: 0,
      max: b.schedule.period,
      step: dt,
      value: b.schedule.phase ?? 0,
      format: fmtSec,
      onInput: (v) => {
        draft!.barriers[bi]!.schedule.phase = v;
      },
    });
  });

  draft.platforms.forEach((p, pi) => {
    if (!p.motion) return;
    const m = p.motion;
    addSlider({
      key: `platform:${p.id}:period`,
      label: `台面「${p.label ?? p.id}」${m.axis.toUpperCase()} 运动周期`,
      min: 1,
      max: 20,
      step: 0.1,
      value: m.period,
      format: fmtSec,
      onInput: (v) => {
        draft!.platforms[pi]!.motion!.period = v;
        // 相位上限随周期变化
        const phaseSlider = els.paramsPanel.querySelector<HTMLInputElement>(
          `[data-key="platform:${p.id}:phase"] input[type="range"]`,
        );
        const phaseWrap = els.paramsPanel.querySelector(`[data-key="platform:${p.id}:phase"] output`);
        if (phaseSlider) {
          phaseSlider.max = String(v);
          if (Number(phaseSlider.value) > v) phaseSlider.value = String(v);
        }
        if (phaseWrap) phaseWrap.textContent = fmtSec(Number(phaseSlider?.value ?? 0));
      },
    });
    addSlider({
      key: `platform:${p.id}:phase`,
      label: `台面「${p.label ?? p.id}」运动相位`,
      min: 0,
      max: m.period,
      step: dt,
      value: m.phase ?? 0,
      format: fmtSec,
      onInput: (v) => {
        draft!.platforms[pi]!.motion!.phase = v;
      },
    });
  });

  addSlider({
    key: 'timeLimit',
    label: '时限 timeLimit',
    min: 2,
    max: 30,
    step: 0.5,
    value: draft.timeLimit,
    format: fmtSec,
    onInput: (v) => {
      draft!.timeLimit = v;
    },
  });
}

function syncSearchControls(): void {
  if (!draft) return;
  els.maxNodesSelect.value = String(draft.search?.maxNodes ?? 600000);
  els.cellSelect.value = String(draft.search?.cellPx ?? 4);
}

els.maxNodesSelect.addEventListener('change', () => {
  if (!draft) return;
  draft.search = { ...(draft.search ?? {}), maxNodes: Number(els.maxNodesSelect.value) };
  onDraftChanged();
});
els.cellSelect.addEventListener('change', () => {
  if (!draft) return;
  draft.search = { ...(draft.search ?? {}), cellPx: Number(els.cellSelect.value) };
  onDraftChanged();
});

function onDraftChanged(): void {
  updateStale();
  scheduleValidate(false);
}

function updateStale(): void {
  if (!draft || !report) {
    els.staleBanner.hidden = true;
    return;
  }
  let fp = '';
  try {
    fp = fingerprintLevel(draft);
  } catch {
    fp = '';
  }
  const stale = fp !== report.inputFingerprint;
  els.staleBanner.hidden = !stale;
  els.staleFp.textContent = `当前 ${fp.slice(0, 8)} / 报告 ${report.inputFingerprint.slice(0, 8)}`;
}

/* ------------------------------------------------------------------ */
/* 校验调度                                                            */
/* ------------------------------------------------------------------ */

function setStatus(state: 'idle' | 'running' | 'done' | 'error', text: string): void {
  els.statusPill.dataset.state = state === 'idle' ? 'idle' : state;
  els.statusPill.textContent = text;
}

function scheduleValidate(immediate: boolean): void {
  window.clearTimeout(debounceTimer);
  const run = (): void => {
    if (!draft || !worker) return;
    const id = ++runId;
    setStatus('running', '校验中…');
    worker.postMessage({ id, level: draft });
  };
  if (immediate) run();
  else debounceTimer = window.setTimeout(run, 220);
}

function showError(message: string): void {
  els.errorBanner.hidden = false;
  els.errorBanner.textContent = message;
  setStatus('error', '错误');
}
function clearError(): void {
  els.errorBanner.hidden = true;
  els.errorBanner.textContent = '';
}

/* ------------------------------------------------------------------ */
/* 报告渲染                                                            */
/* ------------------------------------------------------------------ */

const VERDICT_META: Record<ValidationReport['verdict'], { cls: string; text: string }> = {
  found: { cls: 'found', text: 'FOUND · 找到可重放路线' },
  impossible: { cls: 'impossible', text: 'IMPOSSIBLE · 可确证没路' },
  'search-limited': { cls: 'limited', text: 'SEARCH_LIMIT · 已到搜索限制' },
};

function renderReport(): void {
  if (!report) {
    els.verdictBadge.className = 'badge unknown';
    els.verdictBadge.textContent = '—';
    els.fpText.textContent = '';
    els.summaryText.textContent = '加载关卡后开始校验…';
    els.statsGrid.innerHTML = '';
    els.warningList.innerHTML = '';
    els.routeInfo.textContent = '暂无路线';
    els.waitList.innerHTML = '';
    els.diagBlocked.innerHTML = '<p class="diag-empty">—</p>';
    els.diagReachable.innerHTML = '';
    els.compareRows.innerHTML = '';
    return;
  }
  const meta = VERDICT_META[report.verdict];
  els.verdictBadge.className = `badge ${meta.cls}`;
  els.verdictBadge.textContent = meta.text;
  els.fpText.textContent = `fp ${report.inputFingerprint} · ${report.engineVersion}`;
  els.summaryText.textContent = report.summary;

  const s = report.stats;
  const stats: Array<[string, string]> = [
    ['耗时', `${s.elapsedMs} ms`],
    ['探索节点', s.exploredNodes.toLocaleString()],
    ['动作转移', s.transitions.toLocaleString()],
    ['时间步层', String(s.ticksExplored)],
    ['可达状态', report.diagnostics.reachableCount.toLocaleString()],
    ['dt / 时限', `${report.input.dt}s / ${report.input.timeLimit}s`],
  ];
  els.statsGrid.innerHTML = stats
    .map(([k, v]) => `<div class="stat"><span class="k">${k}</span><span class="v">${v}</span></div>`)
    .join('');

  els.warningList.innerHTML = report.warnings.map((w) => `<li>${escapeHtml(w)}</li>`).join('');

  if (report.route) {
    const r = report.route;
    els.routeInfo.innerHTML =
      `路线 <b>${r.lengthTicks}</b> 步（${r.duration.toFixed(2)}s），出口 tick <b>${r.exitTick}</b>；` +
      `跳跃 ${r.actions.filter((a) => a.jump === 1).length} 次，向左 ${r.actions.filter((a) => a.dir === -1).length} 步。`;
    els.waitList.innerHTML = r.waitSegments
      .map(
        (w) =>
          `<li><span class="tag">tick ${w.startTick}–${w.endTick}</span>` +
          `${w.duration.toFixed(2)}s · 支撑 <b>${escapeHtml(w.supportId)}</b>` +
          (w.onMovingPlatform ? ' · <span style="color:#7dd3fc">周期移动台面随动/等待</span>' : ' · 静态面'),
      )
      .join('') || '<li>无明显原地等待段</li>';
  } else {
    els.routeInfo.textContent = `未找到路线（${report.verdict}）。${
      report.diagnostics.limit ? '可提高搜索预算或栅格精度后重试。' : '诊断面板列出了真实被挡路段与最后可达位置。'
    }`;
    els.waitList.innerHTML = '';
  }

  renderDiagnostics();
  renderCompareRows();
}

function renderDiagnostics(): void {
  if (!report) return;
  const groups = report.diagnostics.blockedGroups;
  if (groups.length === 0) {
    els.diagBlocked.innerHTML = '<p class="diag-empty">没有采集到挡板被挡尝试（瓶颈可能在台面连通性/跳跃能力）。</p>';
  } else {
    els.diagBlocked.innerHTML = groups
      .map((g) => {
        const barrier = report!.input.barriers.find((b) => b.id === g.barrierId);
        const segs = g.segments
          .map(
            (seg, i) =>
              `<button type="button" class="seg-btn" data-tick="${seg.tick}" data-key="${g.barrierId}:${seg.tick}:${i}" ` +
              `title="点击跳到该帧">tick ${String(seg.tick).padStart(3)} t=${seg.t.toFixed(2)}s ` +
              `${actionGlyph(seg.action)}  ${seg.from.x.toFixed(0)},${seg.from.y.toFixed(0)}→${seg.to.x.toFixed(0)},${seg.to.y.toFixed(0)}</button>`,
          )
          .join('');
        return `<div class="diag-group">
          <h4><span>■ 挡板 ${escapeHtml(g.barrierId)}${barrier ? `（${escapeHtml(barrier.label)}）` : ''}</span>
          <span class="cnt">${g.count} 次 · tick ${g.firstTick}–${g.lastTick}</span></h4>
          <div class="seg-list">${segs}</div>
        </div>`;
      })
      .join('');
  }

  const reach = report.diagnostics.lastReachable;
  els.diagReachable.innerHTML =
    '<h3 style="margin-top:12px">最后可达时空位置（BFS 真实访问）</h3>' +
    (reach.length === 0
      ? '<p class="diag-empty">找到路线时无需失败诊断。</p>'
      : `<div class="reach-list">${reach
          .slice(0, 10)
          .map(
            (p) =>
              `<div class="reach-item"><b>tick ${p.tick}</b> t=${p.t.toFixed(2)} · (${p.x.toFixed(0)}, ${p.y.toFixed(0)}) ` +
              `${p.grounded ? `踩 ${escapeHtml(p.support ?? 'bounds')}` : '空中'} · 距出口 ${p.distanceToExit.toFixed(0)}px` +
              (p.blockedAttempts > 0 ? ` · 被挡 ${p.blockedAttempts} 次` : '') + `</div>`,
          )
          .join('')}</div>`);
}

els.diagBlocked.addEventListener('click', (ev) => {
  const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('button.seg-btn');
  if (!btn || !report) return;
  frameIndex = Number(btn.dataset.tick);
  selectedSegmentKey = btn.dataset.key ?? null;
  playing = false;
  updatePlayButton();
  markActiveSegment();
});

function markActiveSegment(): void {
  els.diagBlocked.querySelectorAll<HTMLButtonElement>('button.seg-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.key === selectedSegmentKey);
  });
}

function renderCompareRows(): void {
  if (!baseReport || !report) {
    els.compareRows.innerHTML = '<div class="compare-row"><span class="tag a">A</span><span>基线报告尚未生成</span></div>';
    return;
  }
  const row = (tag: string, r: ValidationReport, label: string): string => `
    <div class="compare-row">
      <span class="tag ${tag}">${tag.toUpperCase()}</span>
      <div>
        <b>${label}</b> · ${VERDICT_META[r.verdict].text}
        <div class="meta">fp ${r.inputFingerprint.slice(0, 8)} · ${r.stats.exploredNodes} 节点 · ${r.stats.ticksExplored} 步层` +
          (r.route ? ` · 路线 ${r.route.lengthTicks} 步/${r.route.duration.toFixed(2)}s` : '') + `</div>
      </div>
    </div>`;
  els.compareRows.innerHTML =
    row('a', baseReport, '加载时原始配置') + row('b', report, '当前滑块参数');
}

els.compareBtn.addEventListener('click', () => {
  if (!baseReport || !report) return;
  const text = formatCompare(
    currentSourceName || 'browser-level.json',
    baseReport,
    report,
    ['（关卡文件加载时的原始参数）'],
    ['（浏览器中拖动后的当前参数 / 搜索设置）'],
  );
  els.compareOut.hidden = false;
  els.compareOut.textContent = text;
  els.compareOut.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
});

/* ------------------------------------------------------------------ */
/* 动作序列条与回放                                                    */
/* ------------------------------------------------------------------ */

function renderActionStrip(): void {
  els.actionStrip.innerHTML = '';
  const r = report;
  if (!r?.route) return;
  r.route.actions.forEach((a: Action, i) => {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = `action-chip${a.jump === 1 ? ' jump' : ''}`;
    chip.textContent = actionGlyph(a);
    chip.title = `动作 #${i}：tick ${i}→${i + 1}，t=${(i * r.input.dt).toFixed(2)}s，dir=${a.dir} jump=${a.jump}`;
    chip.dataset.index = String(i);
    chip.addEventListener('click', () => {
      frameIndex = i + 1;
      playing = false;
      updatePlayButton();
    });
    els.actionStrip.appendChild(chip);
  });
}

function updatePlayButton(): void {
  els.btnPlay.textContent = playing ? '⏸ 暂停' : '▶ 播放';
}

els.btnPlay.addEventListener('click', () => {
  if (!report) return;
  if (!playing && frameIndex >= report.frames.length - 1) frameIndex = 0;
  playing = !playing;
  playbackAcc = 0;
  updatePlayButton();
});
els.btnFirst.addEventListener('click', () => {
  frameIndex = 0;
  playing = false;
  updatePlayButton();
});
els.btnStepBack.addEventListener('click', () => {
  frameIndex = Math.max(0, frameIndex - 1);
  playing = false;
  updatePlayButton();
});
els.btnStepFwd.addEventListener('click', () => {
  frameIndex = Math.min((report?.frames.length ?? 1) - 1, frameIndex + 1);
  playing = false;
  updatePlayButton();
});
els.tickRange.addEventListener('input', () => {
  frameIndex = Number(els.tickRange.value);
  playing = false;
  updatePlayButton();
});
els.speedSelect.addEventListener('change', () => {
  playbackAcc = 0;
});

/* ------------------------------------------------------------------ */
/* 主循环：播放推进 + 画布绘制 + 帧 UI 同步                             */
/* ------------------------------------------------------------------ */

let lastTs = performance.now();
function frameLoop(ts: number): void {
  const deltaSec = Math.min(0.1, (ts - lastTs) / 1000);
  lastTs = ts;

  if (playing && report) {
    playbackAcc += deltaSec * Number(els.speedSelect.value);
    const dt = report.input.dt;
    while (playbackAcc >= dt && frameIndex < report.frames.length - 1) {
      playbackAcc -= dt;
      frameIndex++;
    }
    if (frameIndex >= report.frames.length - 1) {
      playing = false;
      updatePlayButton();
    }
  }

  drawCanvas();
  syncFrameUI();
  requestAnimationFrame(frameLoop);
}

function drawCanvas(): void {
  if (!report) {
    const ctx = els.canvas.getContext('2d');
    if (ctx) {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = els.canvas.clientWidth || 900;
      const h = els.canvas.clientHeight || 520;
      if (els.canvas.width !== Math.round(w * dpr)) {
        els.canvas.width = Math.round(w * dpr);
        els.canvas.height = Math.round(h * dpr);
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = '#0e1320';
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = '#94a3b8';
      ctx.font = '15px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('正在加载关卡并校验…', w / 2, h / 2);
      ctx.textAlign = 'start';
    }
    return;
  }
  const maxFrame = report.frames.length - 1;
  const idx = Math.max(0, Math.min(frameIndex, maxFrame));
  renderScene(els.canvas, report, {
    frameIndex: idx,
    showPath: els.tgPath.checked,
    showReachable: els.tgReachable.checked,
    showBlocked: els.tgBlocked.checked,
    showGrid: els.tgGrid.checked,
    selectedSegmentKey,
  });
}

function syncFrameUI(): void {
  if (!report) return;
  const maxFrame = report.frames.length - 1;
  if (document.activeElement !== els.tickRange) {
    els.tickRange.max = String(maxFrame);
    els.tickRange.value = String(frameIndex);
  } else {
    els.tickRange.max = String(maxFrame);
  }
  const f = report.frames[Math.min(frameIndex, maxFrame)];
  if (f) {
    els.tickLabel.textContent = `tick ${f.tick} / ${maxFrame} · t=${f.t.toFixed(2)}s`;
  }
  const actionIdx = frameIndex - 1;
  if (actionIdx !== lastActionHighlight) {
    lastActionHighlight = actionIdx;
    els.actionStrip.querySelectorAll<HTMLButtonElement>('.action-chip').forEach((chip, i) => {
      chip.classList.toggle('current', i === actionIdx);
      if (i === actionIdx) chip.scrollIntoView({ block: 'nearest', inline: 'center' });
    });
    markActiveSegment();
  }
}

function escapeHtml(s: string): string {
  return s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

/* ------------------------------------------------------------------ */
/* 启动                                                                */
/* ------------------------------------------------------------------ */

updatePlayButton();
requestAnimationFrame(frameLoop);
void loadUrl(BUNDLED_LEVELS[0]!.url, BUNDLED_LEVELS[0]!.url);
