import { buildSampleChart, EXPECTED_TIME_TABLE, EXPECTED_THRESHOLD_CASES } from '../sample.ts';
import { ChartValidationError, parseChartJson, validateChart } from '../validate.ts';
import type { ChartNote, NormalizedChart } from '../types.ts';
import { createTimeline, formatClock, formatMs } from '../timeline.ts';
import type { Timeline } from '../timeline.ts';
import { checkChart } from '../rules.ts';
import type { CheckResult } from '../rules.ts';
import { BOUNDARY_CONVENTIONS, buildReport, reportFileName, renderJsonReport, renderMarkdown } from '../report.ts';
import { Transport, sortNotesForNavigation, stepNote } from '../transport.ts';
import { computeLayout, hitTestNote, renderRoll, ROLL_GUTTER } from './roll.ts';
import type { RollView } from './roll.ts';

const DEFAULT_THRESHOLD = 80;
const STORAGE_KEY = 'gsb-chart-inspector-threshold';

function $(id: string): HTMLElement {
  const element = document.getElementById(id);
  if (!element) throw new Error(`缺少 DOM 元素 #${id}`);
  return element;
}

function make<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function noteTypeLabel(note: ChartNote): string {
  return note.type === 'hold' ? `长按 →tick${note.endTick}` : '点按';
}

export function mountApp(): void {
  const canvas = $('roll-canvas') as HTMLCanvasElement;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('无法创建 Canvas 2D 上下文');
  const ctx: CanvasRenderingContext2D = context;

  // ---- 核心状态：所有位置都来自同一个 Transport / Timeline ----
  let chart: NormalizedChart = validateChart(buildSampleChart());
  let timeline: Timeline = createTimeline(chart);
  let threshold = loadStoredThreshold() ?? chart.settings.minJudgeGapMs;
  let result: CheckResult = checkChart(chart, timeline, threshold);
  let transport = new Transport(timeline);
  let orderedNotes = sortNotesForNavigation(chart.notes, timeline);

  const hiddenTracks = new Set<string>();
  let selectedNoteId: string | undefined;
  let selectedIssueId: string | undefined;
  let selectedUnisonTick: number | undefined;
  let highlightNoteIds: string[] = [];
  const view = { startMs: 0, pxPerMs: 0.12 };
  let following = true;
  let scrubbing = false;
  let cssWidth = 900;
  let cssHeight = 560;
  let toastTimer: ReturnType<typeof setTimeout> | undefined;

  // ---- DOM 引用 ----
  const chartSubtitle = $('chart-subtitle');
  const errorBanner = $('error-banner');
  const issueList = $('issue-list');
  const issueCount = $('issue-count');
  const noteList = $('note-list');
  const noteCount = $('note-count');
  const unisonList = $('unison-list');
  const observationList = $('observation-list');
  const checkTable = $('check-table');
  const thresholdCases = $('threshold-cases');
  const dragCheck = $('drag-check');
  const trackChips = $('track-chips');
  const canvasLegend = $('canvas-legend');
  const conventionList = $('convention-list');
  const hudTimeMs = $('hud-time-ms');
  const hudClock = $('hud-clock');
  const hudBeat = $('hud-beat');
  const hudTick = $('hud-tick');
  const hudStop = $('hud-stop');
  const hudStopTick = $('hud-stop-tick');
  const hudStopRemain = $('hud-stop-remain');
  const seekBar = $('seek-bar') as HTMLInputElement;
  const seekTotal = $('seek-total');
  const btnPlay = $('btn-play') as HTMLButtonElement;
  const btnPrev = $('btn-prev') as HTMLButtonElement;
  const btnNext = $('btn-next') as HTMLButtonElement;
  const btnSample = $('btn-sample') as HTMLButtonElement;
  const btnOpen = $('btn-open') as HTMLButtonElement;
  const fileInput = $('file-input') as HTMLInputElement;
  const btnExportMd = $('btn-export-md') as HTMLButtonElement;
  const btnExportJson = $('btn-export-json') as HTMLButtonElement;
  const btnDownloadSample = $('btn-download-sample') as HTMLButtonElement;
  const btnZoomIn = $('btn-zoom-in') as HTMLButtonElement;
  const btnZoomOut = $('btn-zoom-out') as HTMLButtonElement;
  const btnFit = $('btn-fit') as HTMLButtonElement;
  const btnFollow = $('btn-follow') as HTMLButtonElement;
  const thresholdNumber = $('threshold-number') as HTMLInputElement;
  const thresholdRange = $('threshold-range') as HTMLInputElement;
  const canvasWrap = $('canvas-wrap');

  function loadStoredThreshold(): number | null {
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (raw === null) return null;
      const value = Number(raw);
      return Number.isFinite(value) && value >= 0 ? value : null;
    } catch {
      return null;
    }
  }

  function storeThreshold(value: number): void {
    try {
      window.localStorage.setItem(STORAGE_KEY, String(value));
    } catch {
      // 隐私模式等场景下忽略持久化失败
    }
  }

  function showError(message: string): void {
    errorBanner.hidden = false;
    errorBanner.textContent = message;
  }

  function clearError(): void {
    errorBanner.hidden = true;
    errorBanner.textContent = '';
  }

  function showToast(message: string): void {
    let toast = document.getElementById('app-toast');
    if (!toast) {
      toast = make('div', 'toast');
      toast.id = 'app-toast';
      document.body.appendChild(toast);
    }
    toast.textContent = message;
    toast.classList.add('show');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast?.classList.remove('show'), 3200);
  }

  // ---- 视图几何 ----
  function resizeCanvas(): void {
    const rect = canvas.getBoundingClientRect();
    cssWidth = rect.width > 10 ? rect.width : (canvasWrap.clientWidth || 900);
    cssHeight = rect.height > 10 ? rect.height : 560;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.round(cssWidth * dpr);
    canvas.height = Math.round(cssHeight * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  function fitView(): void {
    const plotW = Math.max(120, cssWidth - ROLL_GUTTER - 8);
    view.pxPerMs = clamp(plotW / Math.max(1, timeline.durationMs + 240), 0.02, 2);
    view.startMs = 0;
    following = true;
    btnFollow.classList.toggle('active', following);
    btnFollow.setAttribute('aria-pressed', String(following));
  }

  function focusTime(timeMs: number, spanMs = 2400): void {
    const plotW = Math.max(120, cssWidth - ROLL_GUTTER - 8);
    view.pxPerMs = clamp(plotW / spanMs, 0.05, 2.5);
    const maxStart = Math.max(0, timeline.durationMs - plotW / view.pxPerMs);
    view.startMs = clamp(timeMs - spanMs * 0.38, 0, maxStart);
    following = false;
    btnFollow.classList.remove('active');
    btnFollow.setAttribute('aria-pressed', 'false');
  }

  function currentRollView(): RollView {
    return {
      chart,
      timeline,
      width: cssWidth,
      height: cssHeight,
      startMs: view.startMs,
      pxPerMs: view.pxPerMs,
      visibleTrackIds: chart.tracks.map((t) => t.id).filter((id) => !hiddenTracks.has(id)),
      playheadMs: transport.timeMs,
      ...(selectedNoteId ? { selectedNoteId } : {}),
      highlightedNoteIds: highlightNoteIds,
      ...(selectedIssueId ? { selectedIssueId } : {}),
      issues: result.issues,
      unisons: result.unisons,
    };
  }

  function draw(): void {
    try {
      renderRoll(ctx, currentRollView());
    } catch (error) {
      console.error('roll render failed', error);
    }
  }

  // ---- HUD / 走带控件 ----
  function updateHud(): void {
    const snapshot = transport.snapshot();
    const beat = timeline.beatAtTick(snapshot.tick);
    hudTimeMs.textContent = `${Math.round(snapshot.timeMs)} ms`;
    hudClock.textContent = formatClock(snapshot.timeMs);
    hudBeat.textContent = `第 ${beat.beatNumber} 拍 · 格 ${beat.cell}/${chart.divisions}`;
    hudTick.textContent = `tick ${snapshot.tick.toFixed(2)} · 拍坐标 ${beat.beatText} · 总 ${chart.endTick} 格`;
    btnPlay.textContent = transport.playing ? '⏸' : '▶';
    if (snapshot.inStop && snapshot.stop) {
      hudStop.hidden = false;
      hudStopTick.textContent = `tick ${snapshot.stop.tick}（第 ${timeline.beatAtTick(snapshot.stop.tick).beatNumber} 拍）`;
      hudStopRemain.textContent = `${Math.ceil(snapshot.stopRemainingMs ?? 0)} ms`;
    } else {
      hudStop.hidden = true;
    }
    if (document.activeElement !== seekBar) {
      seekBar.value = String(Math.round(snapshot.timeMs));
    }
    seekBar.max = String(Math.round(timeline.durationMs));
    seekTotal.textContent = `/ ${Math.round(timeline.durationMs)} ms`;
    const dragLive = document.getElementById('drag-live');
    if (dragLive && selectedNoteId) {
      const note = chart.notes.find((n) => n.id === selectedNoteId);
      if (note) {
        const noteTime = timeline.timeAtTick(note.tick);
        const aligned = Math.abs(transport.timeMs - noteTime) < 1.5;
        dragLive.innerHTML = '';
        dragLive.append(
          document.createTextNode(`当前选中 `),
          make('code', 'mono-id', note.id),
          document.createTextNode(` · ${trackName(note.trackId)} · ${noteTypeLabel(note)} · tick ${note.tick} · 触发 ${formatMs(noteTime)}。播放头 ${Math.round(snapshot.timeMs)} ms：`),
          make('span', aligned ? 'ok-text' : 'warn-text', aligned ? '已对齐 ✓' : '未对齐（拖动 / 单步后应一致）'),
        );
      }
    }
  }

  function trackName(trackId: string): string {
    return chart.tracks.find((t) => t.id === trackId)?.name ?? trackId;
  }

  // ---- 列表面板渲染 ----
  function renderTrackChips(): void {
    trackChips.innerHTML = '';
    for (const track of chart.tracks) {
      const chip = make('button', 'track-chip') as HTMLButtonElement;
      chip.type = 'button';
      chip.setAttribute('aria-pressed', String(!hiddenTracks.has(track.id)));
      const dot = make('span', 'track-dot');
      dot.style.background = track.color ?? '#8ab4d8';
      chip.append(dot, make('span', undefined, track.name));
      if (hiddenTracks.has(track.id)) chip.classList.add('is-hidden');
      chip.addEventListener('click', () => {
        if (hiddenTracks.has(track.id)) hiddenTracks.delete(track.id);
        else hiddenTracks.add(track.id);
        renderTrackChips();
        renderNotes();
      });
      trackChips.append(chip);
    }
  }

  function renderLegend(): void {
    canvasLegend.innerHTML = '';
    for (const track of chart.tracks) {
      const item = make('span', 'legend-item');
      const dot = make('span', 'track-dot');
      dot.style.background = track.color ?? '#8ab4d8';
      item.append(dot, document.createTextNode(track.name));
      canvasLegend.append(item);
    }
    canvasLegend.append(
      make('span', 'legend-item legend-warn', '▲ 规则问题'),
      make('span', 'legend-item legend-unison', '┇ 跨轨齐奏'),
      make('span', 'legend-item legend-stop', '▮ 停拍色带'),
    );
  }

  function renderConventions(): void {
    conventionList.innerHTML = '';
    for (const text of BOUNDARY_CONVENTIONS) {
      conventionList.append(make('li', undefined, text));
    }
  }

  function noteChip(noteId: string): HTMLButtonElement {
    const chip = make('button', 'note-chip') as HTMLButtonElement;
    chip.type = 'button';
    chip.textContent = noteId;
    chip.addEventListener('click', (event) => {
      event.stopPropagation();
      selectNote(noteId, { seek: true, focus: true });
    });
    return chip;
  }

  function renderIssues(): void {
    issueCount.textContent = String(result.issues.length);
    issueList.innerHTML = '';
    if (result.issues.length === 0) {
      issueList.append(make('div', 'empty-hint', `当前阈值 ${result.thresholdMs} ms 下没有发现问题。可降低阈值或载入其他谱面。`));
      return;
    }
    for (const issue of result.issues) {
      const card = make('button', `issue-card kind-${issue.kind}${issue.id === selectedIssueId ? ' selected' : ''}`) as HTMLButtonElement;
      card.type = 'button';
      card.dataset.issueId = issue.id;
      const head = make('div', 'issue-head');
      head.append(
        make('span', `kind-tag kind-tag-${issue.kind}`, issue.kindLabel),
        make('span', 'issue-track', `● ${issue.trackName}`),
        make('span', `severity severity-${issue.severity}`, issue.severity === 'error' ? '冲突' : '提醒'),
      );
      const evidence = make('div', 'issue-evidence');
      const deltaText = issue.evidence.actualDeltaMs !== undefined
        ? `规则实际差：${issue.evidence.actualDeltaMs.toFixed(3)} ms`
        : '';
      evidence.append(make('span', 'evidence-delta', deltaText || issue.evidence.basis));
      if (issue.evidence.thresholdMs !== undefined) {
        evidence.append(make('span', 'evidence-threshold', `阈值 ${issue.evidence.thresholdMs} ms（Δ < 阈值 才判）`));
      }
      const notesRow = make('div', 'issue-notes');
      notesRow.append(make('span', 'muted', '涉及音符：'));
      for (const id of issue.noteIds) notesRow.append(noteChip(id));
      const loc = make('div', 'issue-loc',
        `定位：tick ${issue.anchorTick} · ${formatMs(issue.anchorTimeMs)} · ${formatClock(issue.anchorTimeMs)}`);
      card.append(head, make('div', 'issue-title', issue.title), make('div', 'issue-detail', issue.detail), evidence, notesRow, loc);
      card.addEventListener('click', () => locateIssue(issue.id));
      issueList.append(card);
    }
  }

  function renderNotes(): void {
    noteList.innerHTML = '';
    const visible = orderedNotes.filter((note) => !hiddenTracks.has(note.trackId));
    noteCount.textContent = `${visible.length}/${chart.notes.length} 个音符（点击定位）`;
    for (const note of visible) {
      const row = make('button', `note-row${note.id === selectedNoteId ? ' selected' : ''}`) as HTMLButtonElement;
      row.type = 'button';
      const color = chart.tracks.find((t) => t.id === note.trackId)?.color ?? '#8ab4d8';
      const dot = make('span', 'track-dot');
      dot.style.background = color;
      const info = make('span', 'note-info');
      const beat = timeline.beatAtTick(note.tick);
      info.append(
        make('code', 'mono-id', note.id),
        make('span', 'note-meta', `${note.type === 'hold' ? '长按' : '点按'} · tick ${note.tick} · 第${beat.beatNumber}拍 · ${formatMs(timeline.timeAtTick(note.tick))}`),
      );
      row.append(dot, info);
      row.addEventListener('click', () => selectNote(note.id, { seek: true, focus: true }));
      noteList.append(row);
    }
    if (visible.length === 0) noteList.append(make('div', 'empty-hint', '所有轨道都被隐藏，打开轨道筛选即可恢复。'));
  }

  function renderUnisonsAndObservations(): void {
    unisonList.innerHTML = '';
    if (result.unisons.length === 0) {
      unisonList.append(make('div', 'empty-hint', '没有跨轨道同刻齐奏。'));
    }
    for (const group of result.unisons) {
      const card = make('button', `unison-card${selectedUnisonTick === group.tick ? ' selected' : ''}`) as HTMLButtonElement;
      card.type = 'button';
      const head = make('div', 'unison-head', `齐奏 @ tick ${group.tick} · ${formatMs(group.timeMs)} · ${formatClock(group.timeMs)}`);
      const ids = make('div', 'issue-notes');
      for (const member of group.tracks) {
        const chip = make('span', 'unison-member');
        const dot = make('span', 'track-dot');
        dot.style.background = member.color ?? '#8ab4d8';
        chip.append(dot, document.createTextNode(`${group.noteIds[group.tracks.indexOf(member)] ?? '?'}@${member.trackName}`));
        ids.append(chip);
      }
      card.append(head, ids);
      card.addEventListener('click', () => {
        selectedUnisonTick = group.tick;
        selectedIssueId = undefined;
        selectedNoteId = group.noteIds[0];
        highlightNoteIds = [...group.noteIds];
        focusTime(group.timeMs, 2000);
        renderUnisonsAndObservations();
        renderIssues();
        renderNotes();
      });
      unisonList.append(card);
    }

    observationList.innerHTML = '';
    for (const obs of result.observations) {
      const card = make('div', `obs-card obs-${obs.kind}`);
      card.append(
        make('div', 'obs-kind', obs.kindLabel),
        make('div', 'obs-message', obs.message),
      );
      observationList.append(card);
    }
  }

  function renderCheckTable(): void {
    checkTable.innerHTML = '';
    const table = make('table', 'expected-table');
    const thead = make('thead');
    const headRow = make('tr');
    for (const label of ['tick', '拍坐标', '预期 ms', '实测 ms', '核对', '定位']) {
      headRow.append(make('th', undefined, label));
    }
    thead.append(headRow);
    table.append(thead);
    const tbody = make('tbody');
    for (const row of EXPECTED_TIME_TABLE) {
      const tr = make('tr');
      const actual = row.viaTimeInverse
        ? (timeline.stopBands.find((b) => b.tick === row.tick)?.exitTimeMs ?? row.expectedMs)
        : timeline.timeAtTick(row.tick);
      const ok = Math.abs(actual - row.expectedMs) < 1e-6;
      tr.append(
        make('td', 'mono', String(row.tick)),
        make('td', 'mono', row.beatText),
        make('td', 'mono', String(row.expectedMs)),
        make('td', `mono ${ok ? 'ok-text' : 'warn-text'}`, String(Math.round(actual * 1000) / 1000)),
        make('td', ok ? 'ok-text' : 'warn-text', ok ? '✓' : '✗'),
      );
      const locateCell = make('td');
      const locateBtn = make('button', 'btn btn-mini', '定位') as HTMLButtonElement;
      locateBtn.type = 'button';
      locateBtn.addEventListener('click', () => {
        const noteId = row.noteIds?.[0];
        if (noteId) selectNote(noteId, { seek: true, focus: true });
        else {
          transport.seekTime(row.expectedMs);
          focusTime(row.expectedMs, 1800);
        }
      });
      locateCell.append(locateBtn);
      tr.append(locateCell);
      tbody.append(tr);
    }
    table.append(tbody);
    checkTable.append(table);

    // 表内自检按钮
    const selfCheck = make('button', 'btn btn-mini btn-block', '运行整张测试表核对（预期 vs 当前换算）') as HTMLButtonElement;
    selfCheck.type = 'button';
    selfCheck.addEventListener('click', () => {
      const failures = EXPECTED_TIME_TABLE.filter((row) => {
        const actual = row.viaTimeInverse
          ? (timeline.stopBands.find((b) => b.tick === row.tick)?.exitTimeMs ?? row.expectedMs)
          : timeline.timeAtTick(row.tick);
        return Math.abs(actual - row.expectedMs) > 1e-6;
      });
      showToast(failures.length === 0 ? `测试表 ${EXPECTED_TIME_TABLE.length} 行全部一致 ✓` : `测试表 ${failures.length} 行不一致`);
    });
    checkTable.append(selfCheck);
  }

  function renderThresholdCases(): void {
    thresholdCases.innerHTML = '';
    const title = make('div', 'panel-subtitle', '阈值边界用例（点击切换并核对规则结果）');
    thresholdCases.append(title);
    for (const testCase of EXPECTED_THRESHOLD_CASES) {
      const row = make('button', 'threshold-case') as HTMLButtonElement;
      row.type = 'button';
      const currentIds = result.thresholdMs === testCase.thresholdMs
        ? result.issues.map((i) => i.id).sort()
        : null;
      const expectedIds = [...testCase.expectedIssueIds].sort();
      const passed = currentIds !== null && JSON.stringify(currentIds) === JSON.stringify(expectedIds);
      row.append(
        make('span', 'tc-threshold', `${testCase.thresholdMs} ms`),
        make('span', 'tc-label', testCase.label),
        make('span', `tc-result ${passed ? 'ok-text' : 'muted'}`,
          currentIds === null ? `切到该阈值核对（预期 ${testCase.expectedCount} 条）`
            : passed ? `✓ 当前 ${result.issues.length} 条，与预期一致` : `✗ 当前 ${result.issues.length} 条，预期 ${testCase.expectedCount} 条`),
      );
      row.addEventListener('click', () => {
        setThreshold(testCase.thresholdMs);
        showToast(`阈值已设为 ${testCase.thresholdMs} ms：当前 ${result.issues.length} 条问题`);
      });
      thresholdCases.append(row);
    }
  }

  function renderDragCheck(): void {
    dragCheck.innerHTML = '';
    dragCheck.append(make('div', 'panel-subtitle', '拖动 / 单步选中核对'));
    const live = make('div', 'drag-live', '尚未选中音符：用 ◀ ▶ 单步、点击音符列表或在画布上拖动播放头。');
    live.id = 'drag-live';
    dragCheck.append(live);
    const hint = make('div', 'drag-hint',
      '核对方法：单步跳到 n14 时 HUD 应为 tick 8.625 / 4795 ms；把播放头拖到 4795 ms 后选中状态的「已对齐」应亮起。停拍区间 2720–3220 ms 内拍数锁定 6.00。');
    dragCheck.append(hint);
  }

  function renderAllPanels(): void {
    renderTrackChips();
    renderLegend();
    renderConventions();
    renderIssues();
    renderNotes();
    renderUnisonsAndObservations();
    renderCheckTable();
    renderThresholdCases();
    renderDragCheck();
    chartSubtitle.textContent =
      `${chart.title} · ${chart.tracks.length} 轨道 / ${chart.notes.length} 音符 / ${chart.divisions} 格每拍 · 时长 ${formatClock(timeline.durationMs)}`;
    thresholdNumber.value = String(threshold);
    thresholdRange.value = String(clamp(threshold, 0, 200));
  }

  // ---- 选择 / 定位 ----
  function selectNote(noteId: string, options: { seek?: boolean; focus?: boolean } = {}): void {
    const note = chart.notes.find((n) => n.id === noteId);
    if (!note) return;
    selectedNoteId = noteId;
    selectedUnisonTick = undefined;
    highlightNoteIds = [noteId];
    if (options.seek !== false) transport.seekNote(note);
    if (options.focus) focusTime(timeline.timeAtTick(note.tick), 1600);
    renderNotes();
    renderUnisonsAndObservations();
    updateHud();
  }

  function locateIssue(issueId: string): void {
    const issue = result.issues.find((i) => i.id === issueId);
    if (!issue) return;
    selectedIssueId = issue.id;
    selectedNoteId = issue.noteIds[0];
    selectedUnisonTick = undefined;
    highlightNoteIds = [...issue.noteIds];
    if (hiddenTracks.has(issue.trackId)) {
      hiddenTracks.delete(issue.trackId);
      renderTrackChips();
      renderNotes();
    }
    transport.seekTime(issue.anchorTimeMs);
    focusTime(issue.anchorTimeMs, issue.kind === 'judge-gap' ? 1500 : 2600);
    renderIssues();
    renderNotes();
    renderUnisonsAndObservations();
    updateHud();
    if (typeof canvas.scrollIntoView === 'function') {
      canvas.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }

  function stepNavigation(dir: -1 | 1): void {
    const next = stepNote(orderedNotes, selectedNoteId, dir);
    if (next) selectNote(next.id, { seek: true, focus: true });
  }

  // ---- 阈值 ----
  function setThreshold(value: number): void {
    const next = Number.isFinite(value) ? clamp(value, 0, 10_000) : DEFAULT_THRESHOLD;
    threshold = next;
    result = checkChart(chart, timeline, threshold);
    if (selectedIssueId && !result.issues.some((i) => i.id === selectedIssueId)) {
      selectedIssueId = undefined;
    }
    storeThreshold(threshold);
    thresholdNumber.value = String(threshold);
    thresholdRange.value = String(clamp(threshold, 0, 200));
    renderIssues();
    renderThresholdCases();
  }

  // ---- 载入谱面 ----
  function loadNormalized(next: NormalizedChart, sourceName?: string): void {
    chart = next;
    timeline = createTimeline(chart);
    threshold = loadStoredThreshold() ?? chart.settings.minJudgeGapMs;
    result = checkChart(chart, timeline, threshold);
    transport = new Transport(timeline);
    orderedNotes = sortNotesForNavigation(chart.notes, timeline);
    hiddenTracks.clear();
    selectedNoteId = undefined;
    selectedIssueId = undefined;
    selectedUnisonTick = undefined;
    highlightNoteIds = [];
    clearError();
    resizeCanvas();
    fitView();
    renderAllPanels();
    updateHud();
    if (sourceName) showToast(`已载入 ${sourceName}：${chart.notes.length} 个音符，${result.issues.length} 条问题（阈值 ${threshold} ms）`);
  }

  async function openFile(file: File): Promise<void> {
    try {
      const text = await file.text();
      const normalized = parseChartJson(text);
      loadNormalized(normalized, file.name);
    } catch (error) {
      const message = error instanceof ChartValidationError ? error.message : `读取失败：${error instanceof Error ? error.message : String(error)}`;
      showError(message);
    }
  }

  function exportReport(ext: 'md' | 'json'): void {
    try {
      const report = buildReport(chart, timeline, result, { exportedAt: new Date().toISOString() });
      const content = ext === 'md' ? renderMarkdown(report) : renderJsonReport(report);
      const mime = ext === 'md' ? 'text/markdown;charset=utf-8' : 'application/json;charset=utf-8';
      downloadFile(reportFileName(chart.title, threshold, ext), content, mime);
      showToast(`已导出 ${ext.toUpperCase()} 报告（阈值 ${threshold} ms，${result.issues.length} 条问题）`);
    } catch (error) {
      showError(`导出失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  function downloadFile(filename: string, content: string, mime: string): void {
    const blob = new Blob([content], { type: mime });
    const url = typeof URL.createObjectURL === 'function' ? URL.createObjectURL(blob) : null;
    if (!url) {
      showToast('当前环境不支持浏览器下载；可改用 `npm run check:sample` 或 CLI `check --out` 导出。');
      return;
    }
    const anchor = make('a') as HTMLAnchorElement;
    anchor.href = url;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  }

  // ---- 事件绑定 ----
  btnPlay.addEventListener('click', () => {
    transport.toggle(performance.now());
    if (transport.playing) {
      following = true;
      btnFollow.classList.add('active');
      btnFollow.setAttribute('aria-pressed', 'true');
    }
    updateHud();
  });
  btnPrev.addEventListener('click', () => stepNavigation(-1));
  btnNext.addEventListener('click', () => stepNavigation(1));

  seekBar.addEventListener('input', () => {
    transport.seekTime(Number(seekBar.value));
    following = false;
    btnFollow.classList.remove('active');
    btnFollow.setAttribute('aria-pressed', 'false');
    updateHud();
  });

  thresholdNumber.addEventListener('input', () => {
    const value = Number(thresholdNumber.value);
    if (Number.isFinite(value)) setThreshold(value);
  });
  thresholdRange.addEventListener('input', () => setThreshold(Number(thresholdRange.value)));

  btnZoomIn.addEventListener('click', () => {
    view.pxPerMs = clamp(view.pxPerMs * 1.25, 0.02, 4);
  });
  btnZoomOut.addEventListener('click', () => {
    view.pxPerMs = clamp(view.pxPerMs / 1.25, 0.02, 4);
  });
  btnFit.addEventListener('click', fitView);
  btnFollow.addEventListener('click', () => {
    following = !following;
    btnFollow.classList.toggle('active', following);
    btnFollow.setAttribute('aria-pressed', String(following));
  });

  btnSample.addEventListener('click', () => loadNormalized(validateChart(buildSampleChart()), '内置示例谱面'));
  btnOpen.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    if (file) void openFile(file);
    fileInput.value = '';
  });
  btnExportMd.addEventListener('click', () => exportReport('md'));
  btnExportJson.addEventListener('click', () => exportReport('json'));
  btnDownloadSample.addEventListener('click', () => {
    downloadFile('sample-chart.json', `${JSON.stringify(buildSampleChart(), null, 2)}\n`, 'application/json;charset=utf-8');
  });

  // 画布指针：点音符选中；空白处拖动 = 暂停式拖动定位（与单步 / 播放同一 timeMs）
  function pointerTimeFromEvent(event: PointerEvent): number {
    const rect = canvas.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const layout = computeLayout(currentRollView());
    return layout.timeOfX(x);
  }

  canvas.addEventListener('pointerdown', (event) => {
    const rect = canvas.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    const note = hitTestNote(currentRollView(), x, y);
    if (note) {
      selectNote(note.id, { seek: true, focus: false });
      return;
    }
    scrubbing = true;
    canvas.setPointerCapture(event.pointerId);
    following = false;
    btnFollow.classList.remove('active');
    btnFollow.setAttribute('aria-pressed', 'false');
    transport.seekTime(pointerTimeFromEvent(event));
    updateHud();
  });
  canvas.addEventListener('pointermove', (event) => {
    const rect = canvas.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    if (scrubbing) {
      transport.seekTime(pointerTimeFromEvent(event));
      updateHud();
      return;
    }
    const note = hitTestNote(currentRollView(), x, y);
    canvas.style.cursor = note ? 'pointer' : 'crosshair';
  });
  const endScrub = (event: PointerEvent): void => {
    if (!scrubbing) return;
    scrubbing = false;
    try {
      canvas.releasePointerCapture(event.pointerId);
    } catch {
      // 指针捕获已释放时忽略
    }
  };
  canvas.addEventListener('pointerup', endScrub);
  canvas.addEventListener('pointercancel', endScrub);

  canvas.addEventListener('wheel', (event) => {
    event.preventDefault();
    const rect = canvas.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const layout = computeLayout(currentRollView());
    const timeAtCursor = layout.timeOfX(x);
    const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12;
    view.pxPerMs = clamp(view.pxPerMs * factor, 0.02, 4);
    view.startMs = timeAtCursor - (x - ROLL_GUTTER) / view.pxPerMs;
    following = false;
  }, { passive: false });

  // 拖入 JSON 文件
  window.addEventListener('dragover', (event) => {
    if (event.dataTransfer?.types.includes('Files')) event.preventDefault();
  });
  window.addEventListener('drop', (event) => {
    const file = event.dataTransfer?.files?.[0];
    if (file && /\.json$/i.test(file.name)) {
      event.preventDefault();
      void openFile(file);
    }
  });

  // 键盘快捷键（焦点在表单控件上时不拦截）
  window.addEventListener('keydown', (event) => {
    const target = event.target as HTMLElement | null;
    const tag = target?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) return;
    if (event.code === 'Space') {
      event.preventDefault();
      transport.toggle(performance.now());
      updateHud();
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      stepNavigation(-1);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      stepNavigation(1);
    }
  });

  // 尺寸变化
  const resize = (): void => {
    resizeCanvas();
    draw();
  };
  if (typeof window.ResizeObserver === 'function') {
    const observer = new window.ResizeObserver(resize);
    observer.observe(canvas);
  } else {
    window.addEventListener('resize', resize);
  }

  // ---- 启动：首屏即示例谱面 + 渲染循环 ----
  resizeCanvas();
  fitView();
  renderAllPanels();
  updateHud();

  const frame = (now: number): void => {
    transport.advance(now);
    if (following && transport.playing) {
      const playheadX = cssWidth * 0.34;
      view.startMs = transport.timeMs - (playheadX - ROLL_GUTTER) / view.pxPerMs;
    }
    updateHud();
    draw();
    window.requestAnimationFrame(frame);
  };
  window.requestAnimationFrame(frame);
  showToast('已载入内置示例谱面：4 条问题、4 组合法齐奏；可打开自己的 JSON');
}
