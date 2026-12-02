// app.js — DOM/Canvas controller for the wavecache viewer.
// Coordinate math lives in wave.js (unit-tested under Node).

import {
  anchorZoom,
  clamp,
  dragPan,
  drawWaveform,
  factorForView,
  formatTime,
  frameToX,
  intervalView,
  niceTickStep,
  zoomToFactor,
} from "./wave.js";

const canvas = document.getElementById("wave");
const ctx = canvas.getContext("2d");
const filePathEl = document.getElementById("file-path");
const badgeEl = document.getElementById("cache-badge");
const rebuildBtn = document.getElementById("rebuild-btn");
const bannerEl = document.getElementById("stale-banner");
const staleTextEl = document.getElementById("stale-text");
const bannerRebuildBtn = document.getElementById("banner-rebuild-btn");
const startInput = document.getElementById("start-input");
const endInput = document.getElementById("end-input");
const factorInput = document.getElementById("factor-input");
const readoutEl = document.getElementById("view-readout");
const levelReadoutEl = document.getElementById("level-readout");
const loadingEl = document.getElementById("loading");

const RULER_H = 26;
const COLORS = ["#4fc3f7", "#ff8a65", "#7ee787", "#d2a8ff"];

const state = {
  info: null,
  view: { start: 0, end: 1 },
  env: null,
  cssWidth: 0,
  cssHeight: 0,
  dpr: 1,
  querySeq: 0,
  debounce: null,
  dragging: false,
  dragStartX: 0,
  dragView: null,
};

function setBadge(kind, text) {
  badgeEl.className = `badge badge-${kind}`;
  badgeEl.textContent = text;
}

function showStale(detail) {
  bannerEl.hidden = false;
  staleTextEl.textContent = "缓存已失效：" + (detail || "源文件已修改或缓存不完整，当前不会显示旧结果。");
  rebuildBtn.hidden = false;
  setBadge("stale", "缓存失效");
}

function clearStale() {
  bannerEl.hidden = true;
  rebuildBtn.hidden = true;
}

async function fetchInfo() {
  const res = await fetch("/api/info");
  if (!res.ok) throw new Error(`info HTTP ${res.status}`);
  const info = await res.json();
  state.info = info;
  filePathEl.textContent = `${info.wav.path} · ${info.wav.sample_rate} Hz · ${info.wav.channels} 声道 · ${info.wav.duration.toFixed(2)} s`;
  startInput.max = info.wav.duration;
  endInput.max = info.wav.duration;
  if (info.cache.valid) {
    clearStale();
    setBadge("ok", "缓存有效");
  } else {
    showStale(info.cache.stale_reason);
  }
  return info;
}

function syncIntervalInputs() {
  if (!state.info) return;
  const sr = state.info.wav.sample_rate;
  startInput.value = (state.view.start / sr).toFixed(3);
  endInput.value = (state.view.end / sr).toFixed(3);
  factorInput.value = factorForView(state.view, state.info.wav.total_frames).toFixed(2);
}

function resizeCanvas() {
  const wrap = canvas.parentElement;
  const rect = wrap.getBoundingClientRect();
  state.cssWidth = Math.max(50, Math.floor(rect.width));
  state.cssHeight = Math.max(120, Math.floor(rect.height));
  state.dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.round(state.cssWidth * state.dpr);
  canvas.height = Math.round(state.cssHeight * state.dpr);
  ctx.setTransform(state.dpr, 0, 0, state.dpr, 0, 0);
  draw();
}

function scheduleQuery(delay = 60) {
  clearTimeout(state.debounce);
  state.debounce = setTimeout(loadEnvelope, delay);
}

async function loadEnvelope() {
  if (!state.info) return;
  const seq = ++state.querySeq;
  loadingEl.hidden = false;
  // One envelope segment per CSS pixel is enough: strokes are 1 CSS px and
  // the canvas transform scales backing-store pixels by dpr.  Sending the
  // device pixel count would only push selection toward raw PCM reads.
  const pixels = Math.min(4096, Math.round(state.cssWidth));
  const url =
    `/api/envelope?start_frame=${state.view.start}` +
    `&end_frame=${state.view.end}&pixels=${pixels}`;
  try {
    const res = await fetch(url);
    if (res.status === 409) {
      const err = await res.json().catch(() => ({}));
      showStale(err.detail || err.error);
      loadingEl.hidden = true;
      return;
    }
    if (!res.ok) {
      throw new Error(`envelope HTTP ${res.status}`);
    }
    const env = await res.json();
    if (seq !== state.querySeq) return; // a newer query superseded this one
    state.env = env;
    if (env && state.info && env.total_frames !== state.info.wav.total_frames) {
      // Source was rebuilt underneath us; refresh metadata.
      await fetchInfo();
    }
    clearStale();
    draw();
    updateReadout(env);
  } catch (exc) {
    readoutEl.textContent = "查询失败：" + exc.message;
  } finally {
    if (seq === state.querySeq) loadingEl.hidden = true;
  }
}

function updateReadout(env) {
  if (!state.info || !env) return;
  const sr = env.sample_rate;
  const span = state.view.end - state.view.start;
  const spp = span / Math.max(1, state.cssWidth);
  readoutEl.textContent =
    `${formatTime(state.view.start / sr)} – ${formatTime(state.view.end / sr)}` +
    ` · ${span} 帧 · ${spp.toFixed(2)} 帧/px · 倍率 ${factorForView(state.view, env.total_frames).toFixed(2)}×`;
  levelReadoutEl.textContent =
    env.level === null
      ? "最深缩放：原始 PCM 精确读取"
      : `缓存 L${env.level} · ${env.bucket_frames} 帧/桶 · ${env.points.length} 点` +
        (env.edges_exact ? " · 边缘精确" : " · 边缘桶粒度");
  syncIntervalInputs();
}

function drawRuler() {
  const { cssWidth: width, cssHeight: height } = state;
  const sr = state.info.wav.sample_rate;
  const t0 = state.view.start / sr;
  const t1 = state.view.end / sr;
  const spanSec = Math.max(1e-9, t1 - t0);
  const step = niceTickStep(spanSec, Math.max(4, Math.floor(width / 110)));

  ctx.save();
  ctx.fillStyle = "rgba(255,255,255,0.03)";
  ctx.fillRect(0, 0, width, RULER_H);
  ctx.strokeStyle = "rgba(255,255,255,0.14)";
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, RULER_H - 0.5);
  ctx.lineTo(width, RULER_H - 0.5);
  ctx.stroke();

  const first = Math.ceil(t0 / step - 1e-9) * step;
  ctx.font = "10px ui-monospace, SFMono-Regular, Menlo, monospace";
  ctx.fillStyle = "#8fa0b3";
  ctx.textBaseline = "top";
  for (let t = first; t <= t1 + 1e-9; t += step) {
    const x = frameToX(Math.round(t * sr), state.view, width);
    if (x < -1 || x > width + 1) continue;
    ctx.strokeStyle = "rgba(255,255,255,0.10)";
    ctx.beginPath();
    ctx.moveTo(Math.round(x) + 0.5, RULER_H);
    ctx.lineTo(Math.round(x) + 0.5, height);
    ctx.stroke();
    ctx.fillText(formatTime(t), Math.round(x) + 3, 5);
  }
  ctx.restore();
}

function draw() {
  const { cssWidth: width, cssHeight: height } = state;
  if (!width || !height) return;
  ctx.clearRect(0, 0, width, height);
  drawRuler();
  if (state.env) {
    drawWaveform(ctx, state.env, state.view, {
      width,
      height,
      topPadding: RULER_H + 6,
      laneGap: 14,
      colors: COLORS,
    });
  } else {
    ctx.fillStyle = "#8fa0b3";
    ctx.font = "13px ui-sans-serif, system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.fillText("正在从缓存读取波形…", width / 2, height / 2);
    ctx.textAlign = "left";
  }
}

function setView(next, { immediate = true } = {}) {
  const total = state.info.wav.total_frames;
  state.view = {
    start: clamp(Math.round(next.start), 0, total - 1),
    end: clamp(Math.round(next.end), 1, total),
  };
  if (state.view.end <= state.view.start) {
    state.view.end = Math.min(total, state.view.start + 1);
  }
  draw(); // repaint last envelope at new coordinates immediately
  syncIntervalInputs();
  if (immediate) scheduleQuery(40);
}

// -- interactions ----------------------------------------------------------

canvas.addEventListener("wheel", (e) => {
  e.preventDefault();
  if (!state.info) return;
  const rect = canvas.getBoundingClientRect();
  const x = e.clientX - rect.left;
  const factor = Math.exp(-e.deltaY * 0.0016); // >1 zoom in
  const next = anchorZoom(
    state.view,
    factor,
    x,
    state.cssWidth,
    state.info.wav.total_frames,
  );
  setView(next);
}, { passive: false });

canvas.addEventListener("pointerdown", (e) => {
  if (!state.info) return;
  state.dragging = true;
  state.dragStartX = e.clientX;
  state.dragView = { ...state.view };
  canvas.classList.add("dragging");
  canvas.setPointerCapture(e.pointerId);
});

canvas.addEventListener("pointermove", (e) => {
  if (!state.dragging) return;
  const dx = e.clientX - state.dragStartX;
  // Grab-style pan: dragging right moves content right, revealing earlier
  // frames, so positive pointer dx shifts the window start backward.
  const next = dragPan(
    state.dragView,
    dx,
    state.cssWidth,
    state.info.wav.total_frames,
  );
  state.view = next;
  draw();
});

function endDrag(e) {
  if (!state.dragging) return;
  state.dragging = false;
  canvas.classList.remove("dragging");
  try { canvas.releasePointerCapture(e.pointerId); } catch { /* noop */ }
  scheduleQuery(20);
}
canvas.addEventListener("pointerup", endDrag);
canvas.addEventListener("pointercancel", endDrag);

document.getElementById("reset-btn").addEventListener("click", () => {
  setView({ start: 0, end: state.info.wav.total_frames });
});
document.getElementById("zoom-in-btn").addEventListener("click", () => {
  setView(anchorZoom(state.view, 2, state.cssWidth / 2, state.cssWidth, state.info.wav.total_frames));
});
document.getElementById("zoom-out-btn").addEventListener("click", () => {
  setView(anchorZoom(state.view, 0.5, state.cssWidth / 2, state.cssWidth, state.info.wav.total_frames));
});

document.getElementById("goto-btn").addEventListener("click", applyIntervalInputs);
startInput.addEventListener("keydown", (e) => { if (e.key === "Enter") applyIntervalInputs(); });
endInput.addEventListener("keydown", (e) => { if (e.key === "Enter") applyIntervalInputs(); });

function applyIntervalInputs() {
  if (!state.info) return;
  const sr = state.info.wav.sample_rate;
  const s = parseFloat(startInput.value);
  const en = parseFloat(endInput.value);
  if (!Number.isFinite(s) || !Number.isFinite(en) || en <= s) {
    readoutEl.textContent = "区间无效：结束时间必须大于起始时间（秒）";
    return;
  }
  setView(intervalView(s, en, sr, state.info.wav.total_frames));
}

document.getElementById("factor-btn").addEventListener("click", applyFactor);
factorInput.addEventListener("keydown", (e) => { if (e.key === "Enter") applyFactor(); });
function applyFactor() {
  if (!state.info) return;
  const f = parseFloat(factorInput.value);
  if (!Number.isFinite(f) || f < 1) {
    readoutEl.textContent = "倍率无效：请输入 >= 1 的数字（1 = 整段）";
    return;
  }
  setView(zoomToFactor(state.view, f, state.info.wav.total_frames));
}

window.addEventListener("keydown", (e) => {
  if (!state.info || /INPUT|TEXTAREA/.test(document.activeElement?.tagName || "")) return;
  const total = state.info.wav.total_frames;
  const span = state.view.end - state.view.start;
  if (e.key === "ArrowLeft") {
    e.preventDefault();
    setView(dragPan(state.view, state.cssWidth * 0.1, state.cssWidth, total));
  } else if (e.key === "ArrowRight") {
    e.preventDefault();
    setView(dragPan(state.view, -state.cssWidth * 0.1, state.cssWidth, total));
  } else if (e.key === "+" || e.key === "=") {
    setView(anchorZoom(state.view, 2, state.cssWidth / 2, state.cssWidth, total));
  } else if (e.key === "-" || e.key === "_") {
    setView(anchorZoom(state.view, 0.5, state.cssWidth / 2, state.cssWidth, total));
  } else if (e.key === "Home") {
    setView({ start: 0, end: total });
  }
});

async function rebuild() {
  rebuildBtn.disabled = true;
  bannerRebuildBtn.disabled = true;
  staleTextEl.textContent = "正在重建多级缓存（分块读取，可能需要几秒到几分钟）…";
  setBadge("unknown", "重建中…");
  try {
    const res = await fetch("/api/rebuild", { method: "POST" });
    const payload = await res.json();
    if (!res.ok || !payload.ok) throw new Error(payload.detail || payload.error || `HTTP ${res.status}`);
    await fetchInfo();
    state.view = { start: 0, end: state.info.wav.total_frames };
    syncIntervalInputs();
    await loadEnvelope();
  } catch (exc) {
    setBadge("bad", "重建失败");
    staleTextEl.textContent = "重建失败：" + exc.message;
  } finally {
    rebuildBtn.disabled = false;
    bannerRebuildBtn.disabled = false;
  }
}
rebuildBtn.addEventListener("click", rebuild);
bannerRebuildBtn.addEventListener("click", rebuild);

// -- boot ------------------------------------------------------------------

const resizeObserver = new ResizeObserver(() => {
  resizeCanvas();
  scheduleQuery(120);
});
resizeObserver.observe(canvas.parentElement);

(async function boot() {
  resizeCanvas();
  try {
    await fetchInfo();
    state.view = { start: 0, end: state.info.wav.total_frames };
    syncIntervalInputs();
    await loadEnvelope();
  } catch (exc) {
    filePathEl.textContent = "无法连接本地服务：" + exc.message;
    setBadge("bad", "服务未连接");
    loadingEl.hidden = true;
  }
})();
