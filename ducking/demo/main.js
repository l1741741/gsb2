// Browser audition page. It imports the same renderer as the CLI and slices a
// window out of the fully rendered export, so what you hear at a given local
// second is exactly the export's gain at (offset + local second).
//
// This file must stay browser-safe: no node: imports and no export.js / wav.js.

import { parseWav } from '../src/wav-format.js';
import { renderDucking, sliceForPreview, previewMapping } from '../src/render.js';
import { envelopeColumns, envelopeSegments, linearToDb } from '../src/envelope.js';

const SCENARIOS = {
  overlap: {
    label: 'overlap 区间重叠',
    narration: '../fixtures/audio/overlap-narration.wav',
    bed: '../fixtures/audio/overlap-bed.wav',
    intervals: [
      { start: 1.0, end: 2.0 },
      { start: 1.6, end: 2.4 },
      { start: 2.5, end: 3.0 },
    ],
  },
  phrases: {
    label: 'phrases 短句停顿',
    narration: '../fixtures/audio/phrases-narration.wav',
    bed: '../fixtures/audio/phrases-bed.wav',
    intervals: [
      { start: 1.0, end: 1.4 },
      { start: 1.52, end: 1.92 },
      { start: 3.0, end: 3.4 },
    ],
  },
  tail: {
    label: 'tail 片尾恢复',
    narration: '../fixtures/audio/tail-narration.wav',
    bed: '../fixtures/audio/tail-bed.wav',
    intervals: [
      { start: 1.0, end: 2.2 },
      { start: 2.6, end: 3.4 },
    ],
  },
};

const ids = ['scenario', 'which', 'inputNote', 'depth', 'attack', 'hold', 'release', 'depthOut', 'attackOut',
  'holdOut', 'releaseOut', 'windowStart', 'windowLength', 'windowStartOut', 'windowLengthOut',
  'play', 'playMid', 'stop', 'status', 'position', 'plot', 'plotNote', 'regions'];
const els = Object.fromEntries(ids.map((id) => [id, document.getElementById(id)]));

const state = {
  narration: null,
  bed: null,
  rendered: null,
  columns: null,
  segments: null,
  audioContext: null,
  source: null,
  playing: false,
  lastWindow: null,
};

function options() {
  return {
    depthDb: Number(els.depth.value),
    attack: Number(els.attack.value) / 1000,
    hold: Number(els.hold.value) / 1000,
    release: Number(els.release.value) / 1000,
  };
}

function currentScenario() {
  return SCENARIOS[els.scenario.value];
}

function setStatus(text, kind = 'status') {
  els.status.textContent = text;
  els.status.className = kind;
}

function exportDuration() {
  return state.rendered ? state.rendered.timeline.duration : 8;
}

function windowRange() {
  const start = Number(els.windowStart.value);
  const length = Number(els.windowLength.value);
  const end = Math.min(exportDuration(), start + length);
  return { start: Math.min(start, Math.max(0, exportDuration() - 0.1)), end };
}

function updateLabels() {
  const opts = options();
  const range = windowRange();
  els.depthOut.value = `${opts.depthDb.toFixed(1)} dB`;
  els.attackOut.value = `${Math.round(opts.attack * 1000)} ms`;
  els.holdOut.value = `${Math.round(opts.hold * 1000)} ms`;
  els.releaseOut.value = `${Math.round(opts.release * 1000)} ms`;
  els.windowStartOut.value = `${range.start.toFixed(2)} s`;
  els.windowLengthOut.value = `${Math.max(0, range.end - range.start).toFixed(2)} s`;
}

async function loadTrack(url) {
  const response = await fetch(url, { cache: 'no-store' });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return parseWav(new Uint8Array(await response.arrayBuffer()), url);
}

async function loadScenario() {
  const scenario = currentScenario();
  setStatus(`载入 ${scenario.label} …`);
  const [narration, bed] = await Promise.all([loadTrack(scenario.narration), loadTrack(scenario.bed)]);
  state.narration = narration;
  state.bed = bed;
  els.inputNote.textContent =
    `旁白 ${narration.duration.toFixed(3)} s / ${narration.channels} ch × ${narration.sampleRate} Hz · ` +
    `底乐 ${bed.duration.toFixed(3)} s / ${bed.channels} ch → 导出 ${Math.max(narration.duration, bed.duration).toFixed(3)} s`;
  els.windowStart.max = Math.max(0.1, Math.max(narration.duration, bed.duration) - 0.2).toFixed(2);
  rerender();
  setStatus('就绪：拖动参数或窗口，再点“试听这一段”。', 'ok');
}

function rerender() {
  if (!state.narration || !state.bed) return;
  state.rendered = renderDucking({
    narration: state.narration,
    bed: state.bed,
    intervals: currentScenario().intervals,
    options: options(),
  });
  state.columns = envelopeColumns(state.rendered.envelope, 0.01);
  state.segments = envelopeSegments(state.rendered.envelope);
  clampWindowToTimeline();
  updateLabels();
  fillRegions();
  drawPlot(state.lastWindow);
  fillPosition(state.lastWindow);
}

function clampWindowToTimeline() {
  const duration = exportDuration();
  const start = Math.min(Number(els.windowStart.value), Math.max(0, duration - 0.1));
  const length = Math.min(Number(els.windowLength.value), Math.max(0.1, duration - start));
  els.windowStart.value = start.toFixed(2);
  els.windowLength.value = length.toFixed(2);
}

function fillRegions() {
  const { timeline } = state.rendered;
  els.regions.innerHTML = '';
  for (const region of timeline.regions) {
    const row = document.createElement('tr');
    row.innerHTML = `<td>${region.index}</td>
      <td>${region.start.toFixed(3)}</td><td>${region.end.toFixed(3)}</td>
      <td>${region.holdEndSeconds.toFixed(3)}</td><td>${region.releaseEndSeconds.toFixed(3)}</td>
      <td>${timeline.merge.inputIntervals} → ${timeline.merge.mergedByOverlap} → ${timeline.merge.mergedWithHoldBridge}</td>`;
    els.regions.append(row);
  }
}

function gainAtIndex(rendered, frame) {
  return rendered.envelope.gains[Math.max(0, Math.min(rendered.frames - 1, frame))];
}

function fillPosition(activeWindow) {
  const rendered = state.rendered;
  const range = activeWindow ?? windowRange();
  const startFrame = Math.floor(range.start * rendered.sampleRate);
  const endFrame = Math.min(rendered.frames - 1, Math.floor(range.end * rendered.sampleRate));
  const startGain = linearToDb(gainAtIndex(rendered, startFrame));
  const endGain = linearToDb(gainAtIndex(rendered, endFrame));
  const middle = (range.start + range.end) / 2;
  els.position.innerHTML = `
    <div><b>试听第 0 秒 ↦ 整段</b>${range.start.toFixed(3)} s</div>
    <div><b>试听中点 ↦ 整段</b>${((range.end - range.start) / 2).toFixed(3)} s ↦ ${middle.toFixed(3)} s</div>
    <div><b>映射公式</b><code>preview + ${range.start.toFixed(3)} = export</code></div>
    <div><b>起点增益</b>${startGain.toFixed(2)} dB</div>
    <div><b>终点增益</b>${endGain.toFixed(2)} dB</div>
    <div><b>整段导出</b>0 – ${rendered.timeline.duration.toFixed(3)} s · ${rendered.frames} 帧 @ ${rendered.sampleRate} Hz</div>`;
}

function drawPlot(activeWindow) {
  const canvas = els.plot;
  const ctx = canvas.getContext('2d');
  const width = canvas.width;
  const height = canvas.height;
  const pad = { left: 58, right: 16, top: 20, bottom: 32 };
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = '#0b1620';
  ctx.fillRect(0, 0, width, height);

  const rendered = state.rendered;
  if (!rendered) return;
  const duration = rendered.timeline.duration;
  const opts = rendered.envelope.options;
  const minDb = Math.min(opts.depthDb - 4, -6);
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;
  const x = (s) => pad.left + (Math.min(Math.max(s, 0), duration) / duration) * plotW;
  const y = (db) => pad.top + ((0 - Math.max(minDb, Math.min(0, db))) / (0 - minDb)) * plotH;

  ctx.font = '11px ui-monospace, Menlo, monospace';
  ctx.lineWidth = 1;
  for (let db = 0; db >= minDb - 1e-9; db -= 6) {
    ctx.strokeStyle = '#22394a';
    ctx.beginPath();
    ctx.moveTo(pad.left, y(db));
    ctx.lineTo(width - pad.right, y(db));
    ctx.stroke();
    ctx.fillStyle = '#8ba6b7';
    ctx.fillText(`${db} dB`, 6, y(db) + 4);
  }
  const step = duration <= 10 ? 1 : 2;
  for (let s = 0; s <= duration + 1e-9; s += step) {
    ctx.strokeStyle = 'rgba(34,57,74,0.7)';
    ctx.beginPath();
    ctx.moveTo(x(s), pad.top);
    ctx.lineTo(x(s), height - pad.bottom);
    ctx.stroke();
    ctx.fillStyle = '#8ba6b7';
    ctx.fillText(`${s}s`, x(s) - 5, height - pad.bottom + 15);
  }

  // Attack / hold / release bands in export coordinates.
  for (const segment of state.segments) {
    const color = segment.kind === 'attack'
      ? 'rgba(240,180,41,0.32)'
      : segment.kind === 'hold' ? 'rgba(255,111,97,0.20)' : 'rgba(126,224,162,0.18)';
    ctx.fillStyle = color;
    const top = y(0);
    const bottom = y(segment.kind === 'hold' ? segment.fromDb : segment.toDb);
    ctx.fillRect(x(segment.start), Math.min(top, bottom), Math.max(1, x(segment.end) - x(segment.start)), Math.abs(top - bottom));
  }

  // Audition window on the full-timeline axis.
  const range = activeWindow ?? windowRange();
  ctx.fillStyle = 'rgba(90,209,255,0.11)';
  ctx.strokeStyle = 'rgba(90,209,255,0.9)';
  ctx.fillRect(x(range.start), pad.top, Math.max(1, x(range.end) - x(range.start)), plotH);
  ctx.strokeRect(x(range.start), pad.top, Math.max(1, x(range.end) - x(range.start)), plotH);

  // Gain curve.
  ctx.strokeStyle = '#5ad1ff';
  ctx.lineWidth = 2;
  ctx.beginPath();
  state.columns.forEach((column, index) => {
    const px = x((column.start + column.end) / 2);
    const py = y(column.minDb);
    if (index === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  });
  ctx.stroke();

  ctx.fillStyle = '#8fe4ff';
  ctx.fillText(`▶ ${range.start.toFixed(2)}s`, Math.min(x(range.start) + 4, width - 80), pad.top + 13);
  if (range.end - range.start > 0.1) {
    ctx.fillText(`${range.end.toFixed(2)}s`, Math.max(pad.left + 4, Math.min(width - 44, x(range.end) - 36)), pad.top + 13);
  }
  els.plotNote.textContent =
    `横轴始终是整段 0–${duration.toFixed(2)} s；高亮框是试听窗口（整段 ${range.start.toFixed(3)}–${range.end.toFixed(3)} s）。` +
    '窗口内第 t 秒听到的就是整段第 ' + `${range.start.toFixed(3)}+t` + ' 秒的增益。';
}

function ensureAudio() {
  if (!state.audioContext) {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    state.audioContext = new AudioContextClass({ sampleRate: state.rendered.sampleRate });
  }
  if (state.audioContext.state === 'suspended') state.audioContext.resume();
  return state.audioContext;
}

async function playRange(start, end) {
  const rendered = state.rendered;
  const preview = sliceForPreview(rendered, start, end);
  const context = ensureAudio();
  if (state.source) {
    try { state.source.stop(); } catch { /* already stopped */ }
    state.source = null;
  }

  // The audition can play either the mix or the processed bed. Both are on the
  // same timeline; only the sample source differs.
  const which = els.which.value;
  // sliceForPreview returns the mix; for the bed we take the same frame window
  // from the processed-bed buffer, so both options share one timeline.
  const sourceData = which === 'bed' ? rendered.bedProcessed : rendered.mix;
  const slice = sourceData.subarray(preview.startFrame * preview.channels, preview.endFrame * preview.channels);

  const buffer = context.createBuffer(preview.channels, preview.frames, preview.sampleRate);
  for (let channel = 0; channel < preview.channels; channel += 1) {
    const target = buffer.getChannelData(channel);
    for (let frame = 0; frame < preview.frames; frame += 1) target[frame] = slice[frame * preview.channels + channel];
  }
  const source = context.createBufferSource();
  source.buffer = buffer;
  source.connect(context.destination);
  state.source = source;
  state.playing = true;
  source.onended = () => {
    if (state.source === source) {
      state.playing = false;
      state.source = null;
      setStatus('');
    }
  };
  source.start();

  const mapping = previewMapping(preview);
  state.lastWindow = { start: preview.startSeconds, end: preview.endSeconds };
  fillPosition(state.lastWindow);
  drawPlot(state.lastWindow);
  setStatus(
    `正在试听${which === 'bed' ? '处理过的底乐' : '混音'}：试听 0–${(preview.endSeconds - preview.startSeconds).toFixed(3)} s ` +
    `= 整段 ${preview.startSeconds.toFixed(3)}–${preview.endSeconds.toFixed(3)} s；起点增益 ${mapping.startGain.previewFirstSampleDb.toFixed(2)} dB`,
    'ok',
  );
}

function play() {
  const range = windowRange();
  playRange(range.start, range.end).catch((error) => setStatus(error.message));
}

function playFromRegionMiddle() {
  const region = state.rendered?.timeline.regions[0];
  if (!region) return setStatus('当前素材没有旁白区间');
  const middle = (region.start + region.end) / 2;
  const length = Number(els.windowLength.value);
  els.windowStart.value = middle.toFixed(2);
  els.windowLength.value = length.toFixed(2);
  clampWindowToTimeline();
  updateLabels();
  const range = windowRange();
  playRange(range.start, range.end).catch((error) => setStatus(error.message));
}

function stop() {
  if (state.source) {
    try { state.source.stop(); } catch { /* already stopped */ }
  }
  state.source = null;
  state.playing = false;
  setStatus('已停止');
  state.lastWindow = null;
  fillPosition();
  drawPlot();
}

async function init() {
  try {
    await loadScenario();
  } catch (error) {
    setStatus(`素材加载失败：${error.message}。先在 ducking/ 下运行 npm run fixtures。`);
    return;
  }

  for (const id of ['depth', 'attack', 'hold', 'release']) {
    els[id].addEventListener('input', () => { updateLabels(); rerender(); });
  }
  for (const id of ['windowStart', 'windowLength']) {
    els[id].addEventListener('input', () => { updateLabels(); drawPlot(); fillPosition(); });
  }
  els.scenario.addEventListener('change', () => { stop(); loadScenario().catch((error) => setStatus(error.message)); });
  els.which.addEventListener('change', () => { if (state.lastWindow) drawPlot(state.lastWindow); });
  els.play.addEventListener('click', play);
  els.playMid.addEventListener('click', playFromRegionMiddle);
  els.stop.addEventListener('click', stop);
}

init();
