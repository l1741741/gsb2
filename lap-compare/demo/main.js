/**
 * Demo page: load a session, analyse it, and render the comparison.
 *
 * The page imports the compiled modules from ../dist/src. Run `npm run build`
 * first (the `demo` script does it), then open http://localhost:4188/demo/.
 */

import { parseSession } from '../dist/src/track.js';
import { measureTrack } from '../dist/src/model.js';
import { analyzeLap, compareLaps, progressAtElapsed, timeAtProgress, positionAtProgress } from '../dist/src/analysis.js';
import { buildDeltaCsv, buildPassCsv } from '../dist/src/csv.js';
import { chooseScaleBar, fitCamera, nearestOnPolyline, pan, screenToWorld, worldToScreen, zoomAt } from '../dist/src/view.js';
import {
  DARK_PALETTE,
  clearCanvas,
  drawCarMarker,
  drawLapTrail,
  drawLegend,
  drawProgressCursor,
  drawProgressStrip,
  drawRawPositions,
  drawScaleBar,
  drawTrack,
} from '../dist/src/draw.js';

const palette = DARK_PALETTE;
const canvas = document.querySelector('#scene');
const context = canvas.getContext('2d');
const stripCanvas = document.querySelector('#strip');
const stripContext = stripCanvas.getContext('2d');

const ui = {
  trackName: document.querySelector('#trackName'),
  readout: document.querySelector('#readout'),
  footer: document.querySelector('#footer'),
  scrub: document.querySelector('#scrub'),
  scrubValue: document.querySelector('#scrubValue'),
  play: document.querySelector('#playBtn'),
  modeHint: document.querySelector('#modeHint'),
  panels: {
    laps: document.querySelector('#panel-laps'),
    compare: document.querySelector('#panel-compare'),
    check: document.querySelector('#panel-check'),
  },
  fileInput: document.querySelector('#fileInput'),
  builtin: document.querySelector('#builtinBtn'),
  exportPass: document.querySelector('#exportPass'),
  exportDelta: document.querySelector('#exportDelta'),
  help: document.querySelector('#helpBtn'),
  helpDlg: document.querySelector('#helpDlg'),
  helpClose: document.querySelector('#helpClose'),
};

const REF_COLOUR = palette.reference;
const CMP_COLOUR = palette.compare;
const SUSPECT_COLOUR = palette.offTrack;

const state = {
  session: null,
  track: null,
  laps: [],
  reference: null,
  compare: null,
  mode: 'time',
  followedLap: 'ref',
  scrub: 0,
  playing: false,
  camera: null,
  pointer: null,
  hover: null,
  dragging: false,
  lastDrag: null,
  frame: 0,
};

function formatMs(value) {
  if (value === null || !Number.isFinite(value)) return '—';
  const sign = value < 0 ? '−' : '';
  const abs = Math.abs(value);
  if (abs >= 60_000) {
    const minutes = Math.floor(abs / 60_000);
    const seconds = (abs % 60_000) / 1000;
    return `${sign}${minutes}:${seconds.toFixed(3).padStart(6, '0')}`;
  }
  return `${sign}${(abs / 1000).toFixed(3)} s`;
}

function formatDelta(value) {
  if (value === null || !Number.isFinite(value)) return '—';
  const sign = value > 0 ? '+' : value < 0 ? '−' : '';
  return `${sign}${(Math.abs(value) / 1000).toFixed(3)} s`;
}

function formatProgress(value) {
  if (value === null || !Number.isFinite(value)) return '—';
  return `${value.toFixed(1)} ${state.track?.unit ?? ''}`.trim();
}

function formatDistance(value) {
  if (value === null || !Number.isFinite(value)) return '—';
  return `${value.toFixed(1)} ${state.track?.unit ?? ''}`.trim();
}

async function loadBuiltin() {
  const response = await fetch('../data/demo-session.json', { cache: 'no-store' });
  if (!response.ok) throw new Error(`无法读取内置赛道数据（HTTP ${response.status}）`);
  const raw = await response.json();
  installSession(raw, '内置赛道');
}

function installSession(raw, sourceLabel) {
  let parsed;
  try {
    parsed = parseSession(raw);
  } catch (error) {
    showFatal(error.message);
    return;
  }
  let track;
  try {
    track = measureTrack(parsed.track);
  } catch (error) {
    showFatal(error.message);
    return;
  }
  const laps = parsed.laps.map((lap) => analyzeLap(track, lap));
  state.session = parsed;
  state.track = track;
  state.laps = laps;

  // Pick a valid reference and a valid compare by default, and keep the
  // deliberately suspect laps selectable but never preselected as compare.
  const valid = laps.filter((lap) => lap.status === 'valid');
  state.reference = valid[0] ?? laps[0] ?? null;
  state.compare = valid.find((lap) => lap !== state.reference) ?? null;

  state.mode = 'time';
  state.scrub = 0;
  state.playing = false;
  state.camera = fitCamera(track.bounds, canvas.width, canvas.height, 48);

  ui.trackName.textContent = `${track.data.name} · ${sourceLabel}`;
  ui.footer.textContent = `坐标单位为 ${track.unit}；中心线共 ${track.points.length} 个重采样点，周长 ${track.totalLength.toFixed(1)} ${track.unit}。画面只做等比缩放与平移，不做自动修正。`;
  setMode('time');
  renderPanels();
  updateScrubBounds();
  requestAnimation();
}

function showFatal(message) {
  ui.trackName.textContent = '数据无法载入';
  ui.readout.innerHTML = `<strong style="color:#ff8d97">数据错误</strong><br>${escapeHtml(message)}`;
  ui.footer.textContent = '请检查 JSON 字段：track.centreLine、track.startFinish、track.sectors、laps[].samples。';
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[char]));
}

function totalTimeMax() {
  let max = 0;
  for (const lap of state.laps) {
    if (lap.lapTime !== null) max = Math.max(max, lap.lapTime);
    const last = lap.samples[lap.samples.length - 1];
    if (last) max = Math.max(max, last.t);
  }
  return max;
}

function updateScrubBounds() {
  const total = state.track?.totalLength ?? 100;
  if (state.mode === 'time') {
    const max = Math.max(1000, Math.round(totalTimeMax()));
    ui.scrub.min = '0';
    ui.scrub.max = String(max);
    ui.scrub.step = '10';
    state.scrub = Math.min(state.scrub, max);
  } else {
    ui.scrub.min = '0';
    ui.scrub.max = String(Math.round(total));
    ui.scrub.step = '1';
    state.scrub = Math.min(state.scrub, total);
  }
  ui.scrub.value = String(state.scrub);
  updateScrubLabel();
}

function updateScrubLabel() {
  if (state.mode === 'time') {
    ui.scrubValue.textContent = `${(state.scrub / 1000).toFixed(2)} s`;
  } else {
    ui.scrubValue.textContent = formatProgress(state.scrub);
  }
}

function setMode(mode) {
  state.mode = mode;
  for (const button of document.querySelectorAll('#modeSeg button')) {
    button.classList.toggle('on', button.dataset.mode === mode);
  }
  ui.modeHint.textContent = mode === 'time'
    ? '两车按同一时间轴并排跑，差值是“此刻谁在前面”（进度差）。'
    : '两车在同一进度位置，差值是“谁先到”（时间差）。';
  updateScrubBounds();
  renderPanels();
  requestAnimation();
}

function followedLap() {
  return state.followedLap === 'ref' ? state.reference : state.compare;
}

function carPositions() {
  const ref = state.reference;
  const cmp = state.compare;
  if (!ref) return null;
  if (state.mode === 'time') {
    const refPoint = progressAtElapsed(ref, state.scrub);
    const cmpPoint = cmp ? progressAtElapsed(cmp, state.scrub) : null;
    return { ref: refPoint, cmp: cmpPoint };
  }
  const refPoint = positionAtProgress(ref, state.scrub);
  const cmpPoint = cmp ? positionAtProgress(cmp, state.scrub) : null;
  return { ref: refPoint, cmp: cmpPoint };
}

function refreshLiveCompare() {
  const live = document.querySelector('#liveCompare');
  if (!live || !state.reference || !state.compare) return;
  const comparison = compareLaps(state.reference, state.compare);
  live.innerHTML = renderLiveComparison(comparison);
}

function renderFrame() {
  const width = canvas.width;
  const height = canvas.height;
  const camera = state.camera;
  if (!state.track || !camera) {
    clearCanvas(context, width, height, palette);
    return;
  }
  clearCanvas(context, width, height, palette);
  drawTrack(context, state.track, camera, palette, {
    showCentreLine: false,
    highlightProgress: state.mode === 'progress' ? state.scrub : null,
  });

  const current = carPositions();
  const followed = followedLap();
  if (followed) {
    // Raw positions first (thin), then the progress trail (brighter).
    drawRawPositions(context, followed, camera, palette, { colour: '#7f93a2', radius: 1.3, alpha: 0.5 });
  }

  for (const [lap, colour, dashed] of [
    [state.reference, REF_COLOUR, false],
    [state.compare, CMP_COLOUR, true],
  ]) {
    if (!lap) continue;
    drawLapTrail(context, state.track, lap, camera, palette, {
      colour: lap.status === 'valid' ? colour : SUSPECT_COLOUR,
      dashed: lap.status === 'valid' ? dashed : true,
      decimation: 900,
      showOffTrack: true,
    });
  }

  if (state.mode === 'progress') {
    drawProgressCursor(context, state.track, camera, palette, state.scrub);
  }

  if (current?.ref) {
    drawCarMarker(context, camera, current.ref, REF_COLOUR, ' ' + shortLabel(state.reference), palette);
  }
  if (current?.cmp) {
    drawCarMarker(context, camera, current.cmp, CMP_COLOUR, ' ' + shortLabel(state.compare), palette);
  }

  const entries = [];
  if (state.reference) {
    entries.push({
      label: state.reference.lap.label,
      colour: state.reference.status === 'valid' ? REF_COLOUR : SUSPECT_COLOUR,
      dashed: false,
      status: state.reference.status === 'valid' ? '有效 · 基准' : '可疑 · 仅保留轨迹',
    });
  }
  if (state.compare) {
    entries.push({
      label: state.compare.lap.label,
      colour: state.compare.status === 'valid' ? CMP_COLOUR : SUSPECT_COLOUR,
      dashed: true,
      status: state.compare.status === 'valid' ? '有效 · 对比' : '可疑 · 不生成差值',
    });
  }
  if (entries.length > 0) drawLegend(context, width, entries, palette);

  drawScaleBar(context, width, height, state.track.unit, palette, chooseScaleBar(camera.scale, 100));

  drawReadout(current);
  drawStrip();
  if (state.mode === 'time') refreshLiveCompare();
}

function shortLabel(lap) {
  if (!lap) return '';
  return lap.lap.id;
}

function drawReadout(current) {
  if (!state.track) return;
  const lines = [];
  if (state.mode === 'time') {
    lines.push(`时间 <strong>${(state.scrub / 1000).toFixed(2)} s</strong>（自起终线）`);
  } else {
    lines.push(`进度 <strong>${formatProgress(state.scrub)}</strong>（自起终线）`);
  }
  if (state.pointer) {
    lines.push(`指针：${formatProgress(state.pointer.progress)}，坐标 (${state.pointer.x.toFixed(1)}, ${state.pointer.y.toFixed(1)}) ${state.track.unit}`);
  }
  if (current?.ref) {
    lines.push(`<span style="color:${REF_COLOUR}">■</span> 基准 ${formatProgress(current.ref.progress)} ${state.mode === 'time' ? `· ${(current.ref.elapsed / 1000).toFixed(2)} s` : ''}`);
  }
  if (current?.cmp) {
    lines.push(`<span style="color:${CMP_COLOUR}">■</span> 对比 ${formatProgress(current.cmp.progress)} ${state.mode === 'time' ? `· ${(current.cmp.elapsed / 1000).toFixed(2)} s` : ''}`);
  }
  if (current?.ref && current?.cmp) {
    if (state.mode === 'time') {
      const gap = current.cmp.progress - current.ref.progress;
      lines.push(`进度差 <strong>${gap >= 0 ? '+' : '−'}${Math.abs(gap).toFixed(1)} ${state.track.unit}</strong> ${gap >= 0 ? '（对比圈在前）' : '（基准圈在前）'}`);
    } else {
      const gap = current.cmp.elapsed - current.ref.elapsed;
      lines.push(`到达差 <strong>${formatDelta(gap)}</strong> ${gap >= 0 ? '（对比圈更慢）' : '（对比圈更快）'}`);
    }
  }
  if (state.hover) {
    lines.push(`最近赛段：${escapeHtml(state.hover)}`);
  }
  ui.readout.innerHTML = lines.join('<br>');
}

function drawStrip() {
  const ratio = window.devicePixelRatio || 1;
  const cssWidth = stripCanvas.clientWidth;
  const cssHeight = 22;
  if (stripCanvas.width !== Math.round(cssWidth * ratio) || stripCanvas.height !== Math.round(cssHeight * ratio)) {
    stripCanvas.width = Math.round(cssWidth * ratio);
    stripCanvas.height = Math.round(cssHeight * ratio);
  }
  stripContext.save();
  stripContext.setTransform(ratio, 0, 0, ratio, 0, 0);
  stripContext.clearRect(0, 0, cssWidth, cssHeight);
  if (!state.track) {
    stripContext.restore();
    return;
  }
  const markers = [];
  if (state.mode === 'time') {
    const current = carPositions();
    if (current?.ref) markers.push({ progress: current.ref.progress, colour: REF_COLOUR, label: 'ref' });
    if (current?.cmp) markers.push({ progress: current.cmp.progress, colour: CMP_COLOUR, label: 'cmp' });
  } else {
    if (state.reference) markers.push({ progress: state.scrub, colour: REF_COLOUR, label: 'ref' });
    if (state.compare) markers.push({ progress: state.scrub, colour: CMP_COLOUR, label: 'cmp' });
  }
  drawProgressStrip(stripContext, state.track, 8, 4, Math.max(1, cssWidth - 16), palette, markers, null);
  // Sector tick labels on the strip stay readable at small widths.
  stripContext.save();
  stripContext.font = '10px ui-sans-serif, system-ui, sans-serif';
  stripContext.fillStyle = palette.muted;
  stripContext.restore();
  stripContext.restore();
}

function renderPanels() {
  renderLapsPanel();
  renderComparePanel();
  renderCheckPanel();
  for (const button of document.querySelectorAll('.tabs button')) {
    const panel = ui.panels[button.dataset.tab];
    if (!panel) continue;
    const on = button.classList.contains('on');
    panel.hidden = !on;
  }
}

function statusTag(lap) {
  return lap.status === 'valid'
    ? '<span class="tag valid">有效</span>'
    : '<span class="tag suspect">可疑</span>';
}

function lapMeta(lap) {
  const parts = [];
  parts.push(lap.lapTime === null ? '无整圈时间' : `圈时 ${formatMs(lap.lapTime)}`);
  parts.push(`${lap.samples.length} 采样`);
  parts.push(`${lap.matchedFraction * 100 < 100 ? (lap.matchedFraction * 100).toFixed(0) + '% 匹配' : '全部匹配'}`);
  return parts.join(' · ');
}

function renderLapsPanel() {
  if (!state.track) {
    ui.panels.laps.innerHTML = '<p class="muted">尚未载入数据。</p>';
    return;
  }
  const rows = state.laps.map((lap) => {
    const isRef = state.reference?.lap.id === lap.lap.id;
    const isCmp = state.compare?.lap.id === lap.lap.id;
    const reasons = lap.reasons.map((reason) => `<li>${escapeHtml(reason)}</li>`).join('');
    const notes = lap.notes.map((note) => `<li>${escapeHtml(note)}</li>`).join('');
    return `
      <div class="lap-row ${lap.status === 'valid' ? '' : 'invalid'}">
        <span class="lap-dot" style="background:${lap.status === 'valid' ? (isRef ? REF_COLOUR : CMP_COLOUR) : SUSPECT_COLOUR}"></span>
        <div>
          <div class="name">${escapeHtml(lap.lap.label)}${isRef ? ' <span class="muted">（基准）</span>' : ''}${isCmp ? ' <span class="muted">（对比）</span>' : ''}</div>
          <div class="meta">${lapMeta(lap)}</div>
          ${reasons ? `<ul class="reasons">${reasons}</ul>` : ''}
          ${notes ? `<ul class="notes">${notes}</ul>` : ''}
        </div>
        <div class="controls-col">
          ${statusTag(lap)}
          <select data-lap-select="${escapeHtml(lap.lap.id)}">
            <option value="ref" ${isRef ? 'selected' : ''}>设为基准</option>
            <option value="cmp" ${isCmp ? 'selected' : ''}>设为对比</option>
          </select>
        </div>
      </div>`;
  });
  const warnings = state.track.warnings.length > 0
    ? `<div class="group"><h2>数据提示</h2><ul class="notes">${state.track.warnings.map((w) => `<li>${escapeHtml(w)}</li>`).join('')}</ul></div>`
    : '';
  ui.panels.laps.innerHTML = `
    <div class="group">
      <h2>记录</h2>
      ${rows.join('')}
    </div>
    <div class="group">
      <h2>口径</h2>
      <div class="kv">
        <span class="k">轴线单位</span><span class="v">${escapeHtml(state.track.unit)}</span>
        <span class="k">赛道周长</span><span class="v">${state.track.totalLength.toFixed(1)}</span>
        <span class="k">赛段数</span><span class="v">${state.track.sectors.length}</span>
        <span class="k">重采样间距</span><span class="v">${state.track.spacing}</span>
        <span class="k">离道阈值</span><span class="v">${state.track.locateDistance}</span>
      </div>
    </div>
    ${warnings}`;
  for (const select of ui.panels.laps.querySelectorAll('select[data-lap-select]')) {
    select.addEventListener('change', () => assignLap(select.dataset.lapSelect, select.value));
  }
}

function assignLap(lapId, role) {
  const lap = state.laps.find((entry) => entry.lap.id === lapId);
  if (!lap) return;
  if (role === 'ref') {
    state.reference = lap;
  } else {
    state.compare = lap;
  }
  // Ref and compare must be different laps.
  if (state.reference && state.compare && state.reference.lap.id === state.compare.lap.id) {
    const other = state.laps.find((entry) => entry.lap.id !== lapId);
    if (other) {
      if (role === 'ref') state.compare = other;
      else state.reference = other;
    }
  }
  renderPanels();
  requestAnimation();
}

function findFirstLoss(comparison) {
  if (!comparison.comparable) return null;
  for (const sector of comparison.sectors) {
    if (sector.delta > 0) return sector;
  }
  return null;
}

function sectorSegmentDeltas(comparison) {
  // A sector's own cost is the change in cumulative delta from the previous
  // gate, so a track that is simply slower can be attributed to the right corner.
  const segments = [];
  let previousDelta = 0;
  let previousGate = '起终线';
  for (const sector of comparison.sectors) {
    const segment = sector.delta - previousDelta;
    segments.push({
      gateId: sector.gate.id,
      from: previousGate,
      segment,
      cumulative: sector.delta,
      referenceElapsed: sector.referenceElapsed,
      compareElapsed: sector.compareElapsed,
    });
    previousDelta = sector.delta;
    previousGate = sector.gate.id;
  }
  return segments;
}

function renderComparePanel() {
  if (!state.reference || !state.compare) {
    ui.panels.compare.innerHTML = '<p class="muted">请选择基准圈与对比圈。</p>';
    return;
  }
  const comparison = compareLaps(state.reference, state.compare);
  const banner = comparison.comparable
    ? `<div class="banner ok">可对比：${escapeHtml(state.compare.lap.label)} 相对 ${escapeHtml(state.reference.lap.label)}<small>整圈差 ${formatDelta(comparison.lapTimeDelta)}（负值为更快）</small></div>`
    : `<div class="banner">不生成圈间差值<small>${escapeHtml(comparison.blockedReason ?? '')}</small></div>`;

  const segments = comparison.comparable ? sectorSegmentDeltas(comparison) : [];
  const rows = comparison.comparable
    ? segments.map((segment) => {
      const cls = segment.segment > 0 ? 'up' : segment.segment < 0 ? 'down' : 'flat';
      return `<tr data-sector="${escapeHtml(segment.gateId)}">
        <td>${escapeHtml(segment.gateId)}</td>
        <td>${formatMs(segment.referenceElapsed)}</td>
        <td>${formatMs(segment.compareElapsed)}</td>
        <td class="${cls}">${formatDelta(segment.segment)}</td>
        <td class="${cls}">${formatDelta(segment.cumulative)}</td>
      </tr>`;
    }).join('')
    : '';
  const firstLoss = comparison.comparable
    ? segments.find((segment) => segment.segment > 0) ?? null
    : null;
  const summary = comparison.comparable
    ? firstLoss
      ? `<div class="guard">最先开始丢时间的区间：<strong>${escapeHtml(firstLoss.from)} → ${escapeHtml(firstLoss.gateId)}</strong>，这一段慢 ${formatDelta(firstLoss.segment)}。在“跟随路程”模式下把滑块放在该赛段之前，就能看到两车从这里分开。</div>`
      : '<div class="guard">各区间对比圈都不慢；整圈差为负说明对比圈更快。</div>'
    : '<div class="guard">可疑圈保留轨迹和原因，但不进入差值计算。</div>';

  const guardNote = comparison.comparable
    ? ''
    : `<div class="guard">${state.reference.status !== 'valid' ? `基准圈可疑：${escapeHtml(state.reference.reasons.join('；'))}<br>` : ''}${state.compare.status !== 'valid' ? `对比圈可疑：${escapeHtml(state.compare.reasons.join('；'))}` : ''}</div>`;

  ui.panels.compare.innerHTML = `
    ${banner}
    ${guardNote}
    ${summary}
    ${comparison.comparable ? `
    <table class="delta-table">
      <thead><tr><th>赛段</th><th>基准</th><th>对比</th><th>本段</th><th>累计</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>` : ''}
    <div class="group" style="margin-top:14px">
      <h2>当前进度对照</h2>
      <div id="liveCompare">${renderLiveComparison(comparison)}</div>
    </div>`;
}

function renderLiveComparison(comparison) {
  if (!comparison.comparable) return '<p class="muted">可疑圈不参与实时对照。</p>';
  if (state.mode === 'time') {
    const ref = progressAtElapsed(state.reference, state.scrub);
    const cmp = progressAtElapsed(state.compare, state.scrub);
    if (!ref || !cmp) return '<p class="muted">滑块时间超出某一圈的记录范围。</p>';
    const gap = cmp.progress - ref.progress;
    return `<div class="kv">
      <span class="k">基准进度</span><span class="v">${formatProgress(ref.progress)}</span>
      <span class="k">对比进度</span><span class="v">${formatProgress(cmp.progress)}</span>
      <span class="k">进度差</span><span class="v">${gap >= 0 ? '+' : '−'}${Math.abs(gap).toFixed(1)} ${escapeHtml(state.track.unit)}</span>
    </div>`;
  }
  const target = state.scrub;
  const ref = timeAtProgress(state.reference, target);
  const cmp = timeAtProgress(state.compare, target);
  if (!ref || !cmp) return '<p class="muted">滑块进度超出某一圈的有效记录范围。</p>';
  const gap = cmp.elapsed - ref.elapsed;
  const cls = gap > 0 ? 'up' : gap < 0 ? 'down' : 'flat';
  return `<div class="kv">
    <span class="k">基准到达</span><span class="v">${formatMs(ref.elapsed)}</span>
    <span class="k">对比到达</span><span class="v">${formatMs(cmp.elapsed)}</span>
    <span class="k">到达差</span><span class="v ${cls}">${formatDelta(gap)}</span>
  </div>`;
}

function renderCheckPanel() {
  if (!state.track) {
    ui.panels.check.innerHTML = '<p class="muted">尚未载入数据。</p>';
    return;
  }
  const sectorRows = state.track.sectors.map((gate) => {
    const mid = { x: (gate.from.x + gate.to.x) / 2, y: (gate.from.y + gate.to.y) / 2 };
    return `<div class="kv">
      <span class="k">${escapeHtml(gate.id)}</span><span class="v">进度 ${gate.progress.toFixed(1)}</span>
      <span class="k">&nbsp;</span><span class="v">中点 (${mid.x.toFixed(1)}, ${mid.y.toFixed(1)})</span>
    </div>`;
  }).join('');
  const start = state.track.startFinish;
  const startMid = { x: (start.from.x + start.to.x) / 2, y: (start.from.y + start.to.y) / 2 };
  ui.panels.check.innerHTML = `
    <div class="group">
      <h2>坐标与单位</h2>
      <div class="kv">
        <span class="k">单位</span><span class="v">${escapeHtml(state.track.unit)}</span>
        <span class="k">包围盒 X</span><span class="v">${state.track.bounds.minX.toFixed(1)} … ${state.track.bounds.maxX.toFixed(1)}</span>
        <span class="k">包围盒 Y</span><span class="v">${state.track.bounds.minY.toFixed(1)} … ${state.track.bounds.maxY.toFixed(1)}</span>
        <span class="k">画面缩放</span><span class="v">${state.camera.scale.toFixed(2)} px/${escapeHtml(state.track.unit)}</span>
        <span class="k">起终线中点</span><span class="v">(${startMid.x.toFixed(1)}, ${startMid.y.toFixed(1)})</span>
      </div>
    </div>
    <div class="group">
      <h2>赛段进度</h2>
      ${sectorRows}
    </div>
    <div class="group">
      <h2>数据检查</h2>
      <ul class="notes">
        ${state.track.warnings.length === 0 ? '<li>赛道几何检查通过：赛段顺序单调，起终线穿过中心线。</li>' : state.track.warnings.map((w) => `<li>${escapeHtml(w)}</li>`).join('')}
        ${state.track.reversedCentreLine ? '<li>中心线点序与赛段顺序相反，已按赛段顺序反转方向。</li>' : ''}
        <li>首尾进度已连通：进度 0 位于起终线，跨越起终线时进度取模。</li>
      </ul>
    </div>
    <div class="group">
      <h2>疑点</h2>
      <ul class="reasons">
        ${state.laps.filter((lap) => lap.status !== 'valid').map((lap) => `<li>${escapeHtml(lap.lap.label)}：${escapeHtml(lap.reasons.join('；'))}</li>`).join('') || '<li>本会话没有可疑圈。</li>'}
      </ul>
    </div>`;
}

let animationHandle = 0;
let lastFrameTime = 0;

function requestAnimation() {
  if (animationHandle) return;
  animationHandle = requestAnimationFrame((time) => {
    animationHandle = 0;
    const dt = lastFrameTime === 0 ? 0 : time - lastFrameTime;
    lastFrameTime = time;
    if (state.playing) advancePlayback(dt);
    renderFrame();
    if (state.playing) requestAnimation();
  });
}

function advancePlayback(dt) {
  if (!state.track) return;
  const stepMs = state.mode === 'time' ? 60 : state.track.totalLength * 0.06;
  state.scrub += stepMs;
  const max = Number(ui.scrub.max);
  if (state.scrub > max) {
    state.scrub = 0;
  }
  ui.scrub.value = String(Math.max(0, state.scrub));
  updateScrubLabel();
  if (state.mode === 'time') renderComparePanel();
}

function resize() {
  const wrap = canvas.parentElement;
  const ratio = window.devicePixelRatio || 1;
  const width = Math.max(320, Math.round(wrap.clientWidth * ratio));
  const height = Math.max(240, Math.round(wrap.clientHeight * ratio));
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
    if (state.track) state.camera = fitCamera(state.track.bounds, width, height, 48);
    requestAnimation();
  }
}

function pointerPosition(event) {
  const rect = canvas.getBoundingClientRect();
  const ratio = canvas.width / rect.width;
  return {
    screenX: (event.clientX - rect.left) * ratio,
    screenY: (event.clientY - rect.top) * ratio,
  };
}

function updateHover(screenX, screenY) {
  if (!state.track) return;
  const world = screenToWorld(state.camera, screenX, screenY);
  const projected = nearestOnPolyline(
    state.track.points.map((point) => worldToScreen(state.camera, point)),
    screenX,
    screenY,
    16,
  );
  if (!projected) {
    state.pointer = null;
    state.hover = null;
    requestAnimation();
    return;
  }
  // Use the world point under the polyline segment nearest the cursor.
  const s = state.track.points[projected.index]?.s ?? 0;
  const hit = screenToWorld(state.camera, projected.x, projected.y);
  state.pointer = { progress: s, x: hit.x, y: hit.y };
  state.hover = describeHover(s);
  requestAnimation();
}

function describeHover(progress) {
  const total = state.track.totalLength;
  for (const gate of state.track.sectors) {
    const distance = Math.min(Math.abs(progress - gate.progress), total - Math.abs(progress - gate.progress));
    if (distance < state.track.locateDistance * 2) return `${gate.id}（进度 ${gate.progress.toFixed(1)}）`;
  }
  return `${progress.toFixed(1)} ${state.track.unit} 处`;
}

canvas.addEventListener('pointermove', (event) => {
  const position = pointerPosition(event);
  if (state.dragging && state.lastDrag) {
    state.camera = pan(state.camera, position.screenX - state.lastDrag.x, position.screenY - state.lastDrag.y);
    state.lastDrag = position;
    requestAnimation();
    return;
  }
  updateHover(position.screenX, position.screenY);
});

canvas.addEventListener('pointerleave', () => {
  state.pointer = null;
  state.hover = null;
  requestAnimation();
});

canvas.addEventListener('pointerdown', (event) => {
  if (event.button !== 0) return;
  state.dragging = true;
  state.lastDrag = pointerPosition(event);
  canvas.setPointerCapture(event.pointerId);
});

canvas.addEventListener('pointerup', (event) => {
  state.dragging = false;
  state.lastDrag = null;
  try { canvas.releasePointerCapture(event.pointerId); } catch { /* ignore */ }
});

canvas.addEventListener('wheel', (event) => {
  event.preventDefault();
  const position = pointerPosition(event);
  const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12;
  state.camera = zoomAt(state.camera, position.screenX, position.screenY, factor);
  renderPanels();
  requestAnimation();
}, { passive: false });

ui.scrub.addEventListener('input', () => {
  state.scrub = Number(ui.scrub.value);
  updateScrubLabel();
  requestAnimation();
});

ui.play.addEventListener('click', () => {
  state.playing = !state.playing;
  ui.play.textContent = state.playing ? '❚❚' : '▶';
  lastFrameTime = 0;
  requestAnimation();
});

for (const button of document.querySelectorAll('#modeSeg button')) {
  button.addEventListener('click', () => setMode(button.dataset.mode));
}

for (const button of document.querySelectorAll('#lapSeg button')) {
  button.addEventListener('click', () => {
    state.followedLap = button.dataset.laps;
    for (const other of document.querySelectorAll('#lapSeg button')) {
      other.classList.toggle('on', other.dataset.laps === state.followedLap);
    }
    renderPanels();
    requestAnimation();
  });
}

for (const button of document.querySelectorAll('.tabs button')) {
  button.addEventListener('click', () => {
    for (const other of document.querySelectorAll('.tabs button')) other.classList.toggle('on', other === button);
    renderPanels();
  });
}

ui.fileInput.addEventListener('change', async () => {
  const file = ui.fileInput.files?.[0];
  if (!file) return;
  try {
    const text = await file.text();
    installSession(JSON.parse(text), file.name);
  } catch (error) {
    showFatal(`无法解析 ${file.name}：${error.message}`);
  }
});

ui.builtin.addEventListener('click', () => {
  loadBuiltin().catch((error) => showFatal(error.message));
});

function download(filename, text) {
  const blob = new Blob([text], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

ui.exportPass.addEventListener('click', () => {
  if (!state.laps.length) return;
  const comparison = state.reference && state.compare ? compareLaps(state.reference, state.compare) : null;
  download('sector-passes.csv', buildPassCsv(state.laps, comparison));
});

ui.exportDelta.addEventListener('click', () => {
  if (!state.reference || !state.compare) return;
  download('lap-deltas.csv', buildDeltaCsv(compareLaps(state.reference, state.compare)));
});

ui.help.addEventListener('click', () => ui.helpDlg.showModal());
ui.helpClose.addEventListener('click', () => ui.helpDlg.close());

window.addEventListener('resize', resize);

loadBuiltin().catch((error) => showFatal(error.message));
resize();
