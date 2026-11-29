// Browser demo: renders the same ducking mix as the CLI and lets you audition
// any slice of the export timeline, including one that starts mid-duck.
//
// It loads the committed fixture WAVs from ../fixtures/audio (regenerated with
// `npm run fixtures`), renders the full timeline with
// the shared render.js, and slices local windows out of that rendered mix. The
// canvas plot shows the full timeline plus the audit window's absolute
// position, so the local and export coordinates are visible together.

import { parseWav } from '../src/wav-format.js';
import { renderDucking, sliceForPreview } from '../src/render.js';
import { envelopeColumns, envelopeSegments, linearToDb } from '../src/envelope.js';

const SCENARIO = {
  narrationUrl: '../fixtures/audio/overlap-narration.wav',
  bedUrl: '../fixtures/audio/overlap-bed.wav',
  intervals: [
    { start: 1.0, end: 2.0 },
    { start: 1.6, end: 2.4 },
    { start: 2.5, end: 3.0 },
  ],
};

const state = {
  rendered: null,
  columns: null,
  segments: null,
  audioContext: null,
  source: null,
  playing: null, // {offsetSeconds, duration}
};

const els = {};
for (const id of ['depth', 'attack', 'hold', 'release', 'windowStart', 'windowLength', 'depthOut', 'attackOut',
  'holdOut', 'releaseOut', 'windowStartOut', 'windowLengthOut', 'play', 'playMid', 'stop', 'status',
  'position', 'plot', 'plotNote', 'regions']) {
  els[id] = document.getElementById(id);
}

async function loadTrack(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return parseWav(new Uint8Array(await response.arrayBuffer()), url);
}

function options() {
  return {
    depthDb: Number(els.depth.value),
    attack: Number(els.attack.value) / 1000,
    hold: Number(els.hold.value) / 1000,
    release: Number(els.release.value) / 1000,
  };
}

function windowRange() {
  const start = Number(els.windowStart.value);
  const length = Number(els.windowLength.value);
  return { start, end: Math.min(state.rendered ? state.rendered.timeline.duration : 8, start + length) };
}

function setStatus(text, ok = false) {
  els.status.textContent = text;
  els.status.className = ok ? 'ok' : 'status';
}

function updateLabels() {
  const opts = options();
  els.depthOut.value = `${opts.depthDb.toFixed(1)} dB`;
  els.attackOut.value = `${(opts.attack * 1000).toFixed(0)} ms`;
  els.holdOut.value = `${(opts.hold * 1000).toFixed(0)} ms`;
  els.releaseOut.value = `${(opts.release * 1000).toFixed(0)} ms`;
  const range = windowRange();
  els.windowStartOut.value = `${range.start.toFixed(2)} s`;
  els.windowLengthOut.value = `${(range.end - range.start).toFixed(2)} s`;
}

function rerender() {
  if (!state.narration || !state.bed) return;
  state.rendered = renderDucking({
    narration: state.narration,
    bed: state.bed,
    intervals: SCENARIO.intervals,
    options: options(),
  });
  const duration = state.rendered.timeline.duration;
  els.windowStart.max = Math.max(0, duration - 0.2).toFixed(2);
  state.columns = envelopeColumns(state.rendered.envelope, 0.01);
  state.segments = envelopeSegments(state.rendered.envelope);
  updateLabels();
  drawPlot();
  fillRegions();
  fillPosition();
}

function fillRegions() {
  const timeline = state.rendered.timeline;
  els.regions.innerHTML = '';
  for (const region of timeline.regions) {
    const row = document.createElement('tr');
    row.innerHTML = `
      <td>${region.index}</td>
      <td>${region.start.toFixed(3)} s</td>
      <td>${region.end.toFixed(3)} s</td>
      <td>${region.holdEndSeconds.toFixed(3)} s</td>
      <td>${region.releaseEndSeconds.toFixed(3)} s</td>
      <td>${timeline.merge.inputIntervals}→${timeline.merge.mergedByOverlap}→${timeline.merge.mergedWithHoldBridge}</td>`;
    els.regions.append(row);
  }
}

function fillPosition(preview = null) {
  const rendered = state.rendered;
  const range = windowRange();
  const overlay = preview ?? { startSeconds: range.start, endSeconds: range.end };
  const startGainDb = linearToDb(gainAtIndex(rendered, Math.floor(overlay.startSeconds * rendered.sampleRate)));
  const endFrame = Math.min(rendered.frames - 1, Math.floor(overlay.endSeconds * rendered.sampleRate));
  const endGainDb = linearToDb(gainAtIndex(rendered, endFrame));
  els.position.innerHTML = `
    <div><b>试听起点 (preview s)</b>0.000 s</div>
    <div><b>对应整段导出 (export s)</b>${overlay.startSeconds.toFixed(3)} s</div>
    <div><b>试听中点 → 导出</b>${((overlay.endSeconds - overlay.startSeconds) / 2).toFixed(3)} s → ${((overlay.startSeconds + overlay.endSeconds) / 2).toFixed(3)} s</div>
    <div><b>映射</b><code>preview + ${overlay.startSeconds.toFixed(3)} = export</code></div>
    <div><b>起点增益</b>${startGainDb.toFixed(2)} dB</div>
    <div><b>终点增益</b>${endGainDb.toFixed(2)} dB</div>
    <div><b>整段导出</b>0 – ${rendered.timeline.duration.toFixed(3)} s · ${rendered.timeline.frames} 帧 @ ${rendered.timeline.sampleRate} Hz</div>`;
}

function gainAtIndex(rendered, frame) {
  return rendered.envelope.gains[Math.max(0, Math.min(rendered.frames - 1, frame))];
}

function drawPlot(preview = null) {
  const canvas = els.plot;
  const context = canvas.getContext('2d');
  const width = canvas.width;
  const height = canvas.height;
  const pad = { left: 54, right: 14, top: 18, bottom: 30 };
  context.clearRect(0, 0, width, height);
  context.fillStyle = '#0c1822';
  context.fillRect(0, 0, width, height);

  const duration = state.rendered.timeline.duration;
  const opts = state.rendered.envelope.options;
  const minDb = Math.min(opts.depthDb - 4, -6);
  const x = (s) => pad.left + (s / duration) * (width - pad.left - pad.right);
  const y = (db) => pad.top + (0 - db) / (0 - minDb) * (height - pad.top - pad.bottom);

  context.strokeStyle = '#22394a';
  context.fillStyle = '#8aa4b4';
  context.font = '11px ui-monospace, Menlo, monospace';
  context.lineWidth = 1;
  for (let db = 0; db >= minDb; db -= 6) {
    context.beginPath();
    context.moveTo(pad.left, y(db));
    context.lineTo(width - pad.right, y(db));
    context.stroke();
    context.fillText(`${db} dB`, 6, y(db) + 4);
  }
  const step = duration <= 12 ? 1 : 5;
  for (let s = 0; s <= duration; s += step) {
    context.beginPath();
    context.moveTo(x(s), pad.top);
    context.lineTo(x(s), height - pad.bottom);
    context.stroke();
    context.fillText(`${s}s`, x(s) - 4, height - pad.bottom + 15);
  }

  // Highlight the audition window on the full-timeline axis.
  const window = preview ?? windowRange();
  context.fillStyle = 'rgba(89,214,255,0.10)';
  context.strokeStyle = 'rgba(89,214,255,0.9)';
  context.fillRect(x(window.start), pad.top, Math.max(1, x(window.end) - x(window.start), 1), height - pad.top - pad.bottom);
  context.strokeRect(x(window.start), pad.top, Math.max(1, x(window.end) - x(window.start)), height - pad.top - pad.bottom);

  // Attack/hold shading.
  for (const segment of state.segments) {
    if (segment.kind === 'attack' || segment.kind === 'hold') {
      context.fillStyle = segment.kind === 'attack' ? 'rgba(240,180,41,0.30)' : 'rgba(255,107,107,0.18)';
      context.fillRect(x(segment.start), y(0), Math.max(1, x(segment.end) - x(segment.start)), y(segment.fromDb) - y(0));
    }
  }

  // Gain curve.
  context.strokeStyle = '#59d6ff';
  context.lineWidth = 2;
  context.beginPath();
  state.columns.forEach((column, index) => {
    const px = x((column.start + column.end) / 2);
    const py = y(column.minDb);
    if (index === 0) context.moveTo(px, py);
    else context.lineTo(px, py);
  });
  context.stroke();
  context.lineWidth = 1;

  // Preview edge markers with export coordinates.
  context.fillStyle = '#8fe2ff';
  context.fillText(`▶ ${window.start.toFixed(2)}s`, x(window.start) + 3, pad.top + 12);
  if (window.end - window.start > 0.05) context.fillText(`${window.end.toFixed(2)}s`, Math.min(width - 42, x(window.end) - 34), pad.top + 12);
  els.plotNote.textContent = `画的是整段 0–${duration.toFixed(2)} s 的增益；高亮框是试听窗口，左边界 ${window.start.toFixed(3)} s、右边界 ${window.end.toFixed(3)} s，起播位置即整段导出的同一位置。`;
}

async function ensureAudio() {
  if (!state.audioContext) {
    state.audioContext = new AudioContext({ sampleRate: state.rendered.sampleRate });
    state.source = state.audioContext.createBufferSource();
    state.source.connect(state.audioContext.destination);
  }
  if (state.audioContext.state === 'suspended') await state.audioContext.resume();
  return state.audioContext;
}

async function playRange(start, end) {
  const context = await ensureAudio();
  if (state.source) {
    try { state.source.stop(); } catch { /* already stopped */ }
  }
  const preview = sliceForPreview(state.rendered, start, end);
  const buffer = context.createBuffer(preview.channels, preview.frames, preview.sampleRate);
  for (let c = 0; c < preview.channels; c += 1) {
    const channel = buffer.getChannelData(c);
    for (let f = 0; f < preview.frames; f += 1) channel[f] = preview.data[f * preview.channels + c];
  }
  const source = context.createBufferSource();
  source.buffer = buffer;
  source.connect(context.destination);
  state.source = source;
  state.playing = preview;
  source.onended = () => {
    state.playing = null;
    setStatus('');
    fillPosition(preview);
    drawPlot(preview);
  };
  source.start();
  fillPosition(preview);
  drawPlot(preview);
  const exportStart = preview.startSeconds;
  setStatus(`正在试听：试听 0.000–${(preview.endSeconds - preview.startSeconds).toFixed(3)} s ＝ 整段导出 ${exportStart.toFixed(3)}–${preview.endSeconds.toFixed(3)} s`, true);
}

function play() {
  const range = windowRange();
  playRange(range.start, range.end).catch((error) => setStatus(error.message));
}

function playFromRegionMiddle() {
  const region = state.rendered.timeline.regions[0];
  if (!region) return setStatus('没有旁白区间');
  const middle = (region.start + region.end) / 2;
  const length = Number(els.windowLength.value);
  const start = Math.min(middle, state.rendered.timeline.duration - 0.2);
  const end = Math.min(state.rendered.timeline.duration, start + length);
  els.windowStart.value = start.toFixed(2);
  updateLabels();
  playRange(start, end).catch((error) => setStatus(error.message));
}

function stop() {
  if (state.source) {
    try { state.source.stop(); } catch { /* already stopped */ }
  }
  state.playing = null;
  setStatus('已停止');
  fillPosition();
  drawPlot();
}

async function init() {
  try {
    [state.narration, state.bed] = await Promise.all([loadTrack(SCENARIO.narrationUrl), loadTrack(SCENARIO.bedUrl)]);
  } catch (error) {
    setStatus(`素材加载失败：${error.message}。先在 ducking/ 下运行 npm run fixtures 生成 demo/audio。`);
    return;
  }
  rerender();
  setStatus('就绪：拖动参数或窗口，然后点“试听这一段”。', true);

  for (const id of ['depth', 'attack', 'hold', 'release']) {
    els[id].addEventListener('input', () => { updateLabels(); rerender(); });
  }
  for (const id of ['windowStart', 'windowLength']) {
    els[id].addEventListener('input', () => { updateLabels(); drawPlot(); fillPosition(); });
  }
  els.play.addEventListener('click', play);
  els.playMid.addEventListener('click', playFromRegionMiddle);
  els.stop.addEventListener('click', stop);
}

init();
