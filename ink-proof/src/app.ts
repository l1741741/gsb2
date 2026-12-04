/**
 * Ink Proof 校样页控制器：把纯逻辑模块接到 DOM / Canvas。
 *
 * 所有画面都由 renderFrame(file, settings, T) 纯函数生成；
 * rAF 只负责推进时间，不做任何增量绘制，因此刷新率不影响结果。
 */

import {
  DEFAULT_BRUSH,
  DEFAULT_OVERLAYS,
  type BrushSettings,
  type InkFile,
  type OverlayOptions,
} from './types.js';
import { countPoints, parseInkText, timeRange } from './format.js';
import { buildSampleFile } from './sample.js';
import { analyzeFile, ISSUE_COLORS, ISSUE_LABELS, type FileAnalysis, type IssueKind, type IssueMarker } from './issues.js';
import { computeWidthProfile } from './brush.js';
import { DocumentLayerAllocator, renderFrame } from './render.js';
import { exportPng, exportReplayJson, downloadBlob, renderInkCanvas } from './export.js';
import { runSelfCheck, type SelfCheckReport } from './selftest.js';

/* ------------------------------------------------------------------ */
/* DOM 辅助                                                            */
/* ------------------------------------------------------------------ */

function $<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`缺少 DOM 元素 #${id}`);
  return el as T;
}

function setRangeFill(input: HTMLInputElement): void {
  const min = Number(input.min || 0);
  const max = Number(input.max || 100);
  const v = Number(input.value);
  const pct = max > min ? ((v - min) / (max - min)) * 100 : 0;
  input.style.setProperty('--fill', `${pct}%`);
}

let toastTimer: number | undefined;
function toast(message: string, isError = false): void {
  const el = $<HTMLDivElement>('toast');
  el.textContent = message;
  el.className = `toast${isError ? ' error' : ''}`;
  el.hidden = false;
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    el.hidden = true;
  }, 3600);
}

/* ------------------------------------------------------------------ */
/* 状态                                                                */
/* ------------------------------------------------------------------ */

type ViewMode = 'fit' | 'actual';

interface AppState {
  file: InkFile;
  sourceName: string;
  warnings: string[];
  brush: BrushSettings;
  overlays: OverlayOptions;
  viewMode: ViewMode;
  /** manual 模式下的文档像素→CSS 像素缩放 */
  manualZoom: number;
  time: number;
  playing: boolean;
  playSpeed: number;
  loop: boolean;
  exportScale: number;
  exportCurrentFrame: boolean;
  analysis: FileAnalysis;
}

const sampleFile = buildSampleFile();

const state: AppState = {
  file: sampleFile,
  sourceName: '内置样例 sample-ink.json',
  warnings: [],
  brush: { ...DEFAULT_BRUSH, ...(sampleFile.brush ?? {}) },
  overlays: { ...DEFAULT_OVERLAYS },
  viewMode: 'fit',
  manualZoom: 1,
  time: timeRange(sampleFile).start,
  playing: false,
  playSpeed: 1,
  loop: false,
  exportScale: 1,
  exportCurrentFrame: false,
  analysis: analyzeFile(sampleFile),
};

const stage = $<HTMLCanvasElement>('stage');
const stageCtx = stage.getContext('2d', { alpha: true })!;
const stageScroll = $<HTMLDivElement>('stage-scroll');
const timeSlider = $<HTMLInputElement>('time-slider');
const layerAllocator = new DocumentLayerAllocator();

/** 当前视图变换（文档像素 → backing 像素） */
const view = { cssScale: 1, dpr: Math.min(window.devicePixelRatio || 1, 2) };
let scrubbing = false;
let rafId = 0;
let lastFrameTs = 0;

/* ------------------------------------------------------------------ */
/* 视图布局：文档坐标 → 画布 CSS/backing 的一致换算                     */
/* ------------------------------------------------------------------ */

function layoutCanvas(): void {
  const W = state.file.canvas.width;
  const H = state.file.canvas.height;
  const cw = stageScroll.clientWidth;
  const ch = stageScroll.clientHeight;
  const pad = 64;
  const fitScale = Math.max(0.05, Math.min((cw - pad) / W, (ch - pad) / H));
  const cssScale = state.viewMode === 'fit' ? fitScale : state.manualZoom;
  view.cssScale = cssScale;
  view.dpr = Math.min(window.devicePixelRatio || 1, 2);

  const cssW = Math.max(1, Math.round(W * cssScale));
  const cssH = Math.max(1, Math.round(H * cssScale));
  stage.style.width = `${cssW}px`;
  stage.style.height = `${cssH}px`;
  const backingW = Math.round(cssW * view.dpr);
  const backingH = Math.round(cssH * view.dpr);
  if (stage.width !== backingW || stage.height !== backingH) {
    stage.width = backingW;
    stage.height = backingH;
  }

  const zoomInput = $<HTMLInputElement>('zoom');
  zoomInput.value = String(Math.min(6, Math.max(0.25, cssScale)));
  setRangeFill(zoomInput);
  $<HTMLSpanElement>('zoom-value').textContent = `${Math.round(cssScale * 100)}%`;
  $<HTMLDivElement>('zoom-badge').textContent =
    `文档 ${W}×${H}px · 显示 ${cssW}×${cssH} CSS px ·  backing ${stage.width}×${stage.height}`;
}

/* ------------------------------------------------------------------ */
/* 绘制                                                                */
/* ------------------------------------------------------------------ */

function draw(): void {
  const profiles = state.file.strokes.map((s) => computeWidthProfile(s, state.file.canvas, state.brush));
  renderFrame(stageCtx, state.file, {
    time: state.time,
    brush: state.brush,
    deviceScale: view.cssScale * view.dpr,
    docToCss: view.cssScale,
    dpr: view.dpr,
    overlays: state.overlays,
    analysis: state.analysis,
    decorations: true,
    profiles,
    layers: layerAllocator,
  });
  updateTimeUi();
}

function updateTimeUi(): void {
  const { start, end } = timeRange(state.file);
  if (timeSlider.min !== String(start)) timeSlider.min = String(start);
  if (timeSlider.max !== String(end)) timeSlider.max = String(end);
  if (!scrubbing) timeSlider.value = String(Math.round(state.time));
  $<HTMLSpanElement>('time-current').textContent = `${Math.round(state.time)} ms`;
  $<HTMLSpanElement>('time-duration').textContent = `${Math.round(end)} ms`;
}

function seek(t: number, opts: { scrollToMarker?: IssueMarker | null } = {}): void {
  const { start, end } = timeRange(state.file);
  state.time = Math.min(end, Math.max(start, t));
  draw();
  if (opts.scrollToMarker) {
    const m = opts.scrollToMarker;
    requestAnimationFrame(() => {
      const xCss = m.x * view.cssScale;
      const yCss = m.y * view.cssScale;
      stageScroll.scrollTo({
        left: Math.max(0, xCss - stageScroll.clientWidth / 2),
        top: Math.max(0, yCss - stageScroll.clientHeight / 2),
        behavior: 'smooth',
      });
    });
  }
}

/* ------------------------------------------------------------------ */
/* 播放循环：时间是唯一状态，rAF 频率不影响画面完整性                   */
/* ------------------------------------------------------------------ */

function setPlaying(playing: boolean): void {
  state.playing = playing;
  const btn = $<HTMLButtonElement>('btn-play');
  btn.textContent = playing ? '❚❚' : '▶';
  btn.setAttribute('aria-label', playing ? '暂停' : '播放');
  if (playing) {
    const { end } = timeRange(state.file);
    if (state.time >= end - 0.5) state.time = timeRange(state.file).start;
    lastFrameTs = performance.now();
    cancelAnimationFrame(rafId);
    rafId = requestAnimationFrame(tick);
  } else {
    cancelAnimationFrame(rafId);
  }
}

function tick(ts: number): void {
  if (!state.playing) return;
  const dt = Math.min(100, ts - lastFrameTs); // 切后台回来不跳一大段
  lastFrameTs = ts;
  const { start, end } = timeRange(state.file);
  state.time += dt * state.playSpeed;
  if (state.time >= end) {
    if (state.loop) {
      const dur = end - start;
      state.time = start + ((state.time - start) % dur);
    } else {
      state.time = end;
      draw();
      setPlaying(false);
      return;
    }
  }
  draw();
  rafId = requestAnimationFrame(tick);
}

/* ------------------------------------------------------------------ */
/* 文件载入                                                            */
/* ------------------------------------------------------------------ */

function showParseMessage(warnings: string[], isError = false, message?: string): void {
  const box = $<HTMLDivElement>('parse-warnings');
  if (isError) {
    box.hidden = false;
    box.className = 'warnings error';
    box.textContent = message ?? '文件解析失败';
    return;
  }
  if (warnings.length === 0) {
    box.hidden = true;
    box.textContent = '';
    box.className = 'warnings';
    return;
  }
  box.hidden = false;
  box.className = 'warnings';
  box.textContent = '规范化提示：\n' + warnings.map((w) => `• ${w}`).join('\n');
}

function applyFile(file: InkFile, sourceName: string, warnings: string[]): void {
  state.file = file;
  state.sourceName = sourceName;
  state.warnings = warnings;
  state.analysis = analyzeFile(file);
  if (file.brush) {
    state.brush = { ...DEFAULT_BRUSH, ...file.brush };
    syncBrushControls();
  }
  const range = timeRange(file);
  state.time = range.start;
  setPlaying(false);
  $<HTMLSpanElement>('file-badge').textContent = sourceName;
  $<HTMLSpanElement>('file-badge').title = sourceName;
  renderFileUi();
  layoutCanvas();
  draw();
  showParseMessage(warnings);
}

async function loadFileText(text: string, name: string): Promise<boolean> {
  try {
    const { file, warnings } = parseInkText(text, name);
    applyFile(file, name, warnings);
    toast(`已载入 ${name}：${file.strokes.length} 笔 / ${countPoints(file)} 点`);
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    showParseMessage([], true, `无法读取「${name}」：${msg}`);
    toast('笔迹文件解析失败', true);
    return false;
  }
}

function loadSample(): void {
  const file = buildSampleFile();
  applyFile(file, '内置样例 sample-ink.json', []);
  toast('已载入样例：慢掉头 / 同笔自交 / 两笔相接 / 稀疏段');
  void runAndRenderSelfCheck();
}

async function handleFilePick(file: File): Promise<void> {
  const text = await file.text();
  await loadFileText(text, file.name);
}

/* ------------------------------------------------------------------ */
/* 侧栏 UI：统计 / 体检列表 / 图例                                      */
/* ------------------------------------------------------------------ */

function renderFileUi(): void {
  const f = state.file;
  const range = timeRange(f);
  const stats = $<HTMLDivElement>('file-stats');
  const items: [string, string][] = [
    ['笔画数', String(f.strokes.length)],
    ['采样点', String(countPoints(f))],
    ['文档尺寸', `${f.canvas.width}×${f.canvas.height}`],
    ['时间跨度', `${Math.round(range.end - range.start)} ms`],
  ];
  stats.innerHTML = items
    .map(([k, v]) => `<div class="stat"><span class="k">${k}</span><span class="v">${v}</span></div>`)
    .join('');

  const a = state.analysis;
  const st = a.stats;
  $<HTMLDivElement>('data-stats').innerHTML =
    `数据体检：重复点 <b>${st.duplicatePoints}</b> · 零压点 <b>${st.zeroPressurePoints}</b> · ` +
    `长停顿 <b>${st.longPauses}</b> · 稀疏段 <b>${st.sparseSegments}</b> · ` +
    `折角候选 <b>${st.sharpTurns}</b> · 自交 <b>${st.selfCrossings}</b> · 相接 <b>${st.junctions}</b>`;
  const summary = $<HTMLDivElement>('issue-summary');
  const counts = new Map<IssueKind, number>();
  for (const m of a.markers) counts.set(m.kind, (counts.get(m.kind) ?? 0) + 1);
  summary.innerHTML = [...counts.entries()]
    .map(
      ([kind, n]) =>
        `<span class="issue-chip" style="color:${ISSUE_COLORS[kind]};border-color:${ISSUE_COLORS[kind]}55">
           <span class="dot" style="background:${ISSUE_COLORS[kind]}"></span>${ISSUE_LABELS[kind]} ${n}
         </span>`,
    )
    .join('');

  const list = $<HTMLUListElement>('issue-list');
  list.innerHTML = a.markers
    .map((m, i) => {
      const sid = m.strokeIds.join(' / ');
      return `<li class="issue-item" data-idx="${i}" style="border-left-color:${ISSUE_COLORS[m.kind]}">
        <div class="row1">
          <span class="title" style="color:${ISSUE_COLORS[m.kind]}">${m.label}</span>
          <span class="seek">${Math.round(m.t)}ms · 定位 ↗</span>
        </div>
        <div class="detail">${m.detail}<br><span class="mono">${sid} @ (${m.x.toFixed(0)}, ${m.y.toFixed(0)}) 文档px</span></div>
      </li>`;
    })
    .join('');
  list.querySelectorAll<HTMLElement>('.issue-item').forEach((li) => {
    li.addEventListener('click', () => {
      const idx = Number(li.dataset.idx);
      const marker = state.analysis.markers[idx];
      if (!marker) return;
      seek(marker.t, { scrollToMarker: marker });
    });
  });

  const legend = $<HTMLDivElement>('stage-legend');
  legend.innerHTML = [...counts.entries()]
    .map(
      ([kind, n]) =>
        `<span class="legend-chip"><span class="dot" style="background:${ISSUE_COLORS[kind]}"></span>${ISSUE_LABELS[kind]} · ${n}</span>`,
    )
    .join('');
}

/* ------------------------------------------------------------------ */
/* 自检报告                                                            */
/* ------------------------------------------------------------------ */

async function runAndRenderSelfCheck(): Promise<SelfCheckReport | null> {
  const status = $<HTMLSpanElement>('selftest-status');
  const reportEl = $<HTMLDivElement>('selftest-report');
  status.textContent = '运行中…';
  try {
    const report = await runSelfCheck(state.file);
    status.textContent = report.ok ? '全部通过 ✓' : '存在未通过项';
    status.style.color = report.ok ? '#15803d' : '#b91c1c';
    reportEl.innerHTML = report.results
      .map(
        (r) => `<div class="check-line ${r.pass ? 'pass' : 'fail'}">
          <span class="mark">${r.pass ? '✓' : '✕'}</span>
          <div class="body"><b>${r.name}</b><span>${r.detail}</span></div>
        </div>`,
      )
      .join('');
    window.__INK_PROOF__?.onSelfCheck?.(report);
    return report;
  } catch (err) {
    status.textContent = '自检异常';
    status.style.color = '#b91c1c';
    reportEl.innerHTML = `<div class="check-line fail"><span class="mark">✕</span><div class="body"><b>自检执行失败</b><span>${String(err)}</span></div></div>`;
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* 控件绑定                                                            */
/* ------------------------------------------------------------------ */

type NumericBrushKey =
  | 'maxWidth'
  | 'minWidth'
  | 'pressureGamma'
  | 'speedResponse'
  | 'speedRef'
  | 'widthSmoothing'
  | 'inkAlpha';

const BRUSH_SLIDERS: { id: string; key: NumericBrushKey; labelId: string; fmt: (v: number) => string }[] = [
  { id: 'brush-maxWidth', key: 'maxWidth', labelId: 'val-maxWidth', fmt: (v) => `${v.toFixed(1)} px` },
  { id: 'brush-minWidth', key: 'minWidth', labelId: 'val-minWidth', fmt: (v) => `${v.toFixed(2)} px` },
  { id: 'brush-pressureGamma', key: 'pressureGamma', labelId: 'val-pressureGamma', fmt: (v) => v.toFixed(2) },
  { id: 'brush-speedResponse', key: 'speedResponse', labelId: 'val-speedResponse', fmt: (v) => `${Math.round(v * 100)}%` },
  { id: 'brush-speedRef', key: 'speedRef', labelId: 'val-speedRef', fmt: (v) => `${Math.round(v)} px/s` },
  { id: 'brush-widthSmoothing', key: 'widthSmoothing', labelId: 'val-widthSmoothing', fmt: (v) => `${Math.round(v * 100)}%` },
  { id: 'brush-inkAlpha', key: 'inkAlpha', labelId: 'val-inkAlpha', fmt: (v) => `${Math.round(v * 100)}%` },
];

function syncBrushControls(): void {
  for (const def of BRUSH_SLIDERS) {
    const input = $<HTMLInputElement>(def.id);
    const v = state.brush[def.key];
    input.value = String(v);
    setRangeFill(input);
    $(def.labelId).textContent = def.fmt(v);
  }
  const color = $<HTMLInputElement>('brush-inkColor');
  color.value = state.brush.inkColor;
  $<HTMLSpanElement>('ink-color-value').textContent = state.brush.inkColor;
  document.querySelectorAll<HTMLButtonElement>('#pipeline-mode .seg').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.pipeline === state.brush.pipeline);
  });
}

function bindControls(): void {
  // 文件
  const fileInput = $<HTMLInputElement>('file-input');
  const pick = () => fileInput.click();
  $<HTMLButtonElement>('btn-open').addEventListener('click', pick);
  $<HTMLButtonElement>('btn-open-2').addEventListener('click', pick);
  $<HTMLButtonElement>('btn-sample').addEventListener('click', loadSample);
  $<HTMLButtonElement>('btn-download-sample').addEventListener('click', () => {
    const text = JSON.stringify(buildSampleFile(), null, 2);
    downloadBlob(new Blob([text], { type: 'application/json;charset=utf-8' }), 'sample-ink.json');
    toast('已下载 sample-ink.json');
  });
  fileInput.addEventListener('change', () => {
    const f = fileInput.files?.[0];
    if (f) void handleFilePick(f);
    fileInput.value = '';
  });

  // 拖拽
  const dropHint = $<HTMLDivElement>('drop-hint');
  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => {
    e.preventDefault();
    dragDepth++;
    dropHint.hidden = false;
  });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('dragleave', (e) => {
    e.preventDefault();
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) dropHint.hidden = true;
  });
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    dragDepth = 0;
    dropHint.hidden = true;
    const f = e.dataTransfer?.files?.[0];
    if (f) void handleFilePick(f);
  });

  // 视图模式
  document.querySelectorAll<HTMLButtonElement>('#view-mode .seg').forEach((btn) => {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.mode as ViewMode;
      state.viewMode = mode;
      if (mode === 'actual') state.manualZoom = 1;
      document.querySelectorAll<HTMLButtonElement>('#view-mode .seg').forEach((b) => b.classList.toggle('active', b === btn));
      layoutCanvas();
      draw();
    });
  });
  const zoomInput = $<HTMLInputElement>('zoom');
  zoomInput.addEventListener('input', () => {
    state.manualZoom = Number(zoomInput.value);
    state.viewMode = 'actual';
    document.querySelectorAll<HTMLButtonElement>('#view-mode .seg').forEach((b) => b.classList.remove('active'));
    setRangeFill(zoomInput);
    layoutCanvas();
    draw();
  });
  const zoomBy = (factor: number) => {
    state.viewMode = 'actual';
    state.manualZoom = Math.min(6, Math.max(0.25, state.manualZoom * factor));
    document.querySelectorAll<HTMLButtonElement>('#view-mode .seg').forEach((b) => b.classList.remove('active'));
    layoutCanvas();
    draw();
  };
  $<HTMLButtonElement>('zoom-in').addEventListener('click', () => zoomBy(1.25));
  $<HTMLButtonElement>('zoom-out').addEventListener('click', () => zoomBy(1 / 1.25));
  $<HTMLButtonElement>('zoom-fit').addEventListener('click', () => {
    state.viewMode = 'fit';
    document.querySelectorAll<HTMLButtonElement>('#view-mode .seg').forEach((b) =>
      b.classList.toggle('active', b.dataset.mode === 'fit'),
    );
    layoutCanvas();
    draw();
  });

  // 叠加层开关
  const overlayBindings: [string, keyof OverlayOptions][] = [
    ['ov-grid', 'grid'],
    ['ov-points', 'points'],
    ['ov-polyline', 'polyline'],
    ['ov-issues', 'issues'],
  ];
  for (const [id, key] of overlayBindings) {
    $<HTMLInputElement>(id).addEventListener('change', (e) => {
      state.overlays[key] = (e.target as HTMLInputElement).checked;
      draw();
    });
  }

  // 笔刷滑块
  for (const def of BRUSH_SLIDERS) {
    const input = $<HTMLInputElement>(def.id);
    input.addEventListener('input', () => {
      const v = Number(input.value);
      state.brush[def.key] = v;
      $(def.labelId).textContent = def.fmt(v);
      setRangeFill(input);
      draw();
    });
  }
  $<HTMLInputElement>('brush-inkColor').addEventListener('input', (e) => {
    state.brush.inkColor = (e.target as HTMLInputElement).value;
    $<HTMLSpanElement>('ink-color-value').textContent = state.brush.inkColor;
    draw();
  });

  // 管线切换
  document.querySelectorAll<HTMLButtonElement>('#pipeline-mode .seg').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.brush.pipeline = btn.dataset.pipeline === 'segments' ? 'segments' : 'ribbon';
      document.querySelectorAll<HTMLButtonElement>('#pipeline-mode .seg').forEach((b) =>
        b.classList.toggle('active', b === btn),
      );
      draw();
    });
  });

  // 回放传输
  $<HTMLButtonElement>('btn-play').addEventListener('click', () => setPlaying(!state.playing));
  $<HTMLButtonElement>('btn-first').addEventListener('click', () => {
    setPlaying(false);
    seek(timeRange(state.file).start);
  });
  $<HTMLButtonElement>('btn-last').addEventListener('click', () => {
    setPlaying(false);
    seek(timeRange(state.file).end);
  });
  $<HTMLButtonElement>('btn-step-back').addEventListener('click', () => {
    setPlaying(false);
    seek(state.time - 50);
  });
  $<HTMLButtonElement>('btn-step-fwd').addEventListener('click', () => {
    setPlaying(false);
    seek(state.time + 50);
  });
  $<HTMLSelectElement>('play-speed').addEventListener('change', (e) => {
    state.playSpeed = Number((e.target as HTMLSelectElement).value);
  });
  $<HTMLInputElement>('loop-play').addEventListener('change', (e) => {
    state.loop = (e.target as HTMLInputElement).checked;
  });

  // 时间条：pointer 拖拽期间不被播放循环回写
  timeSlider.addEventListener('pointerdown', () => {
    scrubbing = true;
  });
  window.addEventListener('pointerup', () => {
    scrubbing = false;
  });
  timeSlider.addEventListener('input', () => {
    state.time = Number(timeSlider.value);
    draw();
  });

  // 键盘快捷键（仅在非表单控件焦点时接管空格/方向）
  window.addEventListener('keydown', (e) => {
    const target = e.target as HTMLElement | null;
    const tag = target?.tagName;
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || target?.isContentEditable) return;
    if (e.code === 'Space' && tag !== 'BUTTON') {
      e.preventDefault();
      setPlaying(!state.playing);
    } else if (e.code === 'ArrowLeft' || e.code === 'ArrowRight') {
      if (tag === 'BUTTON') return;
      e.preventDefault();
      setPlaying(false);
      seek(state.time + (e.code === 'ArrowRight' ? 1 : -1) * (e.shiftKey ? 500 : 50));
    }
  });

  // 自检
  $<HTMLButtonElement>('btn-selftest').addEventListener('click', () => void runAndRenderSelfCheck());

  // 导出倍率
  const customScale = $<HTMLInputElement>('export-scale-custom');
  const syncExportScaleUi = (scale: number) => {
    $<HTMLSpanElement>('custom-scale-value').textContent = `${scale.toFixed(1)}×`;
    customScale.value = String(scale);
    setRangeFill(customScale);
    document.querySelectorAll<HTMLButtonElement>('#export-scale .seg').forEach((b) => {
      b.classList.toggle('active', Math.abs(Number(b.dataset.scale) - scale) < 0.001);
    });
    const f = state.file;
    $<HTMLParagraphElement>('export-info').textContent =
      `输出尺寸 ${Math.round(f.canvas.width * scale)}×${Math.round(f.canvas.height * scale)} px（透明背景）；位置与笔宽按 ${scale}× 等比。`;
  };
  document.querySelectorAll<HTMLButtonElement>('#export-scale .seg').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.exportScale = Number(btn.dataset.scale);
      syncExportScaleUi(state.exportScale);
    });
  });
  customScale.addEventListener('input', () => {
    state.exportScale = Number(customScale.value);
    syncExportScaleUi(state.exportScale);
  });
  $<HTMLInputElement>('export-current-frame').addEventListener('change', (e) => {
    state.exportCurrentFrame = (e.target as HTMLInputElement).checked;
  });

  $<HTMLButtonElement>('btn-export-png').addEventListener('click', async () => {
    const btn = $<HTMLButtonElement>('btn-export-png');
    btn.disabled = true;
    try {
      // 导出始终走稳定 Ribbon，不受屏幕对照模式影响
      const exportBrush: BrushSettings = { ...state.brush, pipeline: 'ribbon' };
      const time = state.exportCurrentFrame ? state.time : undefined;
      const base = baseNameFor(state.sourceName);
      const info = await exportPng(state.file, exportBrush, state.exportScale, base, time);
      $<HTMLParagraphElement>('export-info').textContent =
        `已导出 ${info.filename}（${info.width}×${info.height}，透明 PNG）。可在高分辨率图中核对转弯边缘、交叉均匀度与条纹/缝隙。`;
      toast(`PNG 已导出：${info.width}×${info.height}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      toast(`导出失败：${msg}`, true);
    } finally {
      btn.disabled = false;
    }
  });

  $<HTMLButtonElement>('btn-export-json').addEventListener('click', () => {
    try {
      const name = exportReplayJson(state.file, state.brush, baseNameFor(state.sourceName));
      toast(`已导出可重放数据：${name}`);
    } catch (err) {
      toast(`导出失败：${String(err)}`, true);
    }
  });

  // 尺寸变化
  const ro = new ResizeObserver(() => {
    layoutCanvas();
    draw();
  });
  ro.observe(stageScroll);
  window.addEventListener('resize', () => {
    layoutCanvas();
    draw();
  });
}

function baseNameFor(sourceName: string): string {
  const base = sourceName.replace(/\.[^.]+$/, '').replace(/[^a-zA-Z0-9_\-一-龥]+/g, '-');
  return base || 'ink-proof';
}

/* ------------------------------------------------------------------ */
/* 自动化 / 无头校验 API                                                */
/* ------------------------------------------------------------------ */

export interface InkProofApi {
  getState: () => Readonly<AppState>;
  loadSample: () => void;
  loadText: (text: string, name?: string) => Promise<boolean>;
  seek: (t: number) => void;
  setBrush: (patch: Partial<BrushSettings>) => void;
  setOverlay: (key: keyof OverlayOptions, value: boolean) => void;
  runSelfCheck: () => Promise<SelfCheckReport | null>;
  renderExportCanvas: (scale: number, time?: number, pipeline?: 'ribbon' | 'segments') => HTMLCanvasElement;
  onSelfCheck?: (report: SelfCheckReport) => void;
}

const api: InkProofApi = {
  getState: () => state,
  loadSample,
  loadText: (text, name = 'automation.json') => loadFileText(text, name),
  seek: (t) => seek(t),
  setBrush: (patch) => {
    Object.assign(state.brush, patch);
    syncBrushControls();
    draw();
  },
  setOverlay: (key, value) => {
    state.overlays[key] = value;
    const input = document.getElementById(`ov-${key}`) as HTMLInputElement | null;
    if (input) input.checked = value;
    draw();
  },
  runSelfCheck: () => runAndRenderSelfCheck(),
  renderExportCanvas: (scale, time, pipeline) => {
    const brush: BrushSettings = { ...state.brush, pipeline: pipeline ?? 'ribbon' };
    return renderInkCanvas(state.file, brush, { scale, time });
  },
};

declare global {
  interface Window {
    __INK_PROOF__?: InkProofApi;
  }
}
window.__INK_PROOF__ = api;

/* ------------------------------------------------------------------ */
/* 启动                                                                */
/* ------------------------------------------------------------------ */

function init(): void {
  syncBrushControls();
  bindControls();
  renderFileUi();
  syncExportScaleInit();
  layoutCanvas();
  draw();
  // 首屏后自动跑一次像素自检，报告直接展示在侧栏
  window.setTimeout(() => void runAndRenderSelfCheck(), 400);
}

function syncExportScaleInit(): void {
  const customScale = $<HTMLInputElement>('export-scale-custom');
  customScale.value = '1';
  $<HTMLSpanElement>('custom-scale-value').textContent = '1.0×';
  setRangeFill(customScale);
  $<HTMLParagraphElement>('export-info').textContent =
    `输出尺寸 ${state.file.canvas.width}×${state.file.canvas.height} px（透明背景）；位置与笔宽按倍率等比。`;
}

init();
