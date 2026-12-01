/* WaveCache local viewer — dependency-free Canvas 2D.
 *
 * Time is always handled as absolute seconds on the source timeline. The
 * server chooses a pyramid level (or raw PCM) per query; returned columns
 * carry their own absolute frame range, so peaks are drawn at their true
 * positions even while a pan/zoom request is in flight. Level switches are
 * therefore alignment-preserving by construction.
 */
(function () {
  "use strict";

  const COLORS = ["#4dd0e1", "#ffb74d", "#a5d6a7", "#ce93d8"];
  const RULER_H = 26;
  const PAD_BOTTOM = 10;
  const LANE_GAP = 16;
  const MIN_WINDOW_SEC = 0.01; // 10 ms: comfortably below one short spike scale

  const waveCanvas = document.getElementById("wave");
  const miniCanvas = document.getElementById("mini");
  const loadingEl = document.getElementById("loading");
  const errorEl = document.getElementById("error");
  const fileMetaEl = document.getElementById("fileMeta");
  const badgeEl = document.getElementById("cacheBadge");
  const inStart = document.getElementById("inStart");
  const inEnd = document.getElementById("inEnd");
  const btnApply = document.getElementById("btnApply");
  const btnZoomIn = document.getElementById("btnZoomIn");
  const btnZoomOut = document.getElementById("btnZoomOut");
  const btnFit = document.getElementById("btnFit");
  const chkExact = document.getElementById("chkExact");
  const stCursor = document.getElementById("stCursor");
  const stWindow = document.getElementById("stWindow");
  const stScale = document.getElementById("stScale");
  const stMode = document.getElementById("stMode");

  const state = {
    info: null,
    start: 0,
    end: 0,
    exact: false,
    peaks: null,      // last main-canvas response
    mini: null,       // full-range minimap response
    cursorX: null,
    reqSeq: 0,
    abortCtrl: null,
    drag: null,
    miniDrag: false,
    wheelQueued: null,
  };

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  function duration() {
    return state.info ? state.info.wav.duration_sec : 0;
  }

  function showError(msg) {
    errorEl.textContent = msg;
    errorEl.classList.remove("hidden");
  }
  function clearError() {
    errorEl.textContent = "";
    errorEl.classList.add("hidden");
  }

  // ---------------------------------------------------------------- canvas
  function fitCanvas(cv) {
    const dpr = window.devicePixelRatio || 1;
    const w = cv.clientWidth || 1;
    const h = cv.clientHeight || 1;
    const pw = Math.round(w * dpr);
    const ph = Math.round(h * dpr);
    if (cv.width !== pw || cv.height !== ph) {
      cv.width = pw;
      cv.height = ph;
    }
    const ctx = cv.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { ctx, w, h };
  }

  function niceStep(raw) {
    if (!(raw > 0) || !isFinite(raw)) return 1;
    const pow = Math.pow(10, Math.floor(Math.log10(raw)));
    const n = raw / pow;
    const f = n < 1.5 ? 1 : n < 3 ? 2 : n < 7 ? 5 : 10;
    return f * pow;
  }

  function fmtTime(t, step) {
    if (t < 60) {
      const dec = step < 0.01 ? 3 : step < 1 ? 2 : 1;
      return t.toFixed(dec) + "s";
    }
    const m = Math.floor(t / 60);
    const s = t - m * 60;
    return m + ":" + (s < 10 ? "0" : "") + s.toFixed(step < 1 ? 1 : 0);
  }

  function drawRuler(ctx, w, h, viewStart, viewEnd) {
    const span = viewEnd - viewStart;
    const pxPerSec = w / span;
    const step = niceStep(74 / pxPerSec);
    ctx.fillStyle = "#11161d";
    ctx.fillRect(0, 0, w, RULER_H);
    ctx.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";
    ctx.textBaseline = "middle";
    ctx.lineWidth = 1;
    const first = Math.ceil(viewStart / step - 1e-12) * step;
    for (let t = first; t <= viewEnd + step * 1e-6; t += step) {
      const x = (t - viewStart) * pxPerSec;
      if (x < -1 || x > w + 1) continue;
      ctx.strokeStyle = "#232c38";
      ctx.beginPath();
      ctx.moveTo(Math.round(x) + 0.5, RULER_H);
      ctx.lineTo(Math.round(x) + 0.5, h - PAD_BOTTOM);
      ctx.stroke();
      ctx.fillStyle = "#8b98a9";
      ctx.textAlign = x < 24 ? "left" : x > w - 24 ? "right" : "center";
      ctx.fillText(fmtTime(t, step), x, RULER_H / 2 + 1);
    }
    return pxPerSec;
  }

  function peakXMap(q, c, i, C, w, viewStart, pxPerSec) {
    // Column i's own absolute time range comes from the response itself.
    const pStart = q.start_frame / q.sample_rate;
    const pSpan = (q.end_frame - q.start_frame) / q.sample_rate;
    const colSec = pSpan / C;
    const t0 = pStart + i * colSec;
    const x = (t0 - viewStart) * pxPerSec;
    const bw = Math.max(1, colSec * pxPerSec);
    return { x, bw };
  }

  function drawWave() {
    if (!state.info) return;
    const { ctx, w, h } = fitCanvas(waveCanvas);
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = "#0d1117";
    ctx.fillRect(0, 0, w, h);

    const viewStart = state.start;
    const viewEnd = state.end;
    const pxPerSec = drawRuler(ctx, w, h, viewStart, viewEnd);

    const ch = state.info.wav.channels;
    const laneH = (h - RULER_H - PAD_BOTTOM - LANE_GAP * (ch - 1)) / ch;

    for (let c = 0; c < ch; c++) {
      const top = RULER_H + c * (laneH + LANE_GAP);
      const center = top + laneH / 2;
      const amp = Math.max(4, laneH / 2 - 4);
      const color = COLORS[c % COLORS.length];

      ctx.fillStyle = "#10151d";
      ctx.fillRect(0, top, w, laneH);
      ctx.strokeStyle = "#2a3442";
      ctx.lineWidth = 1;
      ctx.strokeRect(0.5, top + 0.5, w - 1, laneH - 1);

      // zero baseline
      ctx.strokeStyle = "#394556";
      ctx.beginPath();
      ctx.moveTo(0, Math.round(center) + 0.5);
      ctx.lineTo(w, Math.round(center) + 0.5);
      ctx.stroke();

      ctx.fillStyle = color;
      ctx.font = "bold 11px ui-monospace, SFMono-Regular, Menlo, monospace";
      ctx.textAlign = "left";
      ctx.textBaseline = "top";
      ctx.fillText(ch === 2 ? (c === 0 ? "L 左声道" : "R 右声道") : "CH" + (c + 1), 8, top + 5);

      const pk = state.peaks && state.peaks.channels[c];
      if (pk) {
        const q = state.peaks.query;
        const C = q.columns;
        ctx.fillStyle = color;
        ctx.globalAlpha = 0.92;
        for (let i = 0; i < C; i++) {
          const mx = clamp(pk.max[i], -1, 1);
          const mn = clamp(pk.min[i], -1, 1);
          const yHi = center - mx * amp;
          const yLo = center - mn * amp;
          const { x, bw } = peakXMap(q, c, i, C, w, viewStart, pxPerSec);
          if (x + bw < 0 || x > w) continue;
          ctx.fillRect(x, yHi, bw, Math.max(1, yLo - yHi));
        }
        ctx.globalAlpha = 1;
      }
    }

    // cursor line
    if (state.cursorX != null && state.cursorX >= 0 && state.cursorX <= w) {
      ctx.strokeStyle = "rgba(230,237,243,0.55)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(Math.round(state.cursorX) + 0.5, RULER_H);
      ctx.lineTo(Math.round(state.cursorX) + 0.5, h - PAD_BOTTOM);
      ctx.stroke();
    }
  }

  function drawMini() {
    if (!state.info) return;
    const { ctx, w, h } = fitCanvas(miniCanvas);
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = "#0d1117";
    ctx.fillRect(0, 0, w, h);

    const dur = duration();
    const ch = state.info.wav.channels;
    const pk = state.mini;
    if (pk) {
      const q = pk.query;
      const C = q.columns;
      const pStart = q.start_frame / q.sample_rate;
      const pSpan = (q.end_frame - q.start_frame) / q.sample_rate;
      for (let c = 0; c < ch; c++) {
        const data = pk.channels[c];
        const center = h / 2;
        const amp = h / 2 - 5;
        ctx.fillStyle = COLORS[c % COLORS.length];
        ctx.globalAlpha = 0.75;
        for (let i = 0; i < C; i++) {
          const t = pStart + ((i + 0.5) / C) * pSpan;
          const x = (t / dur) * w;
          const bw = Math.max(1, (pSpan / C / dur) * w);
          const yHi = center - clamp(data.max[i], -1, 1) * amp;
          const yLo = center - clamp(data.min[i], -1, 1) * amp;
          ctx.fillRect(x, yHi, bw, Math.max(1, yLo - yHi));
        }
        ctx.globalAlpha = 1;
      }
    }

    const x0 = (state.start / dur) * w;
    const x1 = (state.end / dur) * w;
    ctx.fillStyle = "rgba(230,237,243,0.14)";
    ctx.fillRect(x0, 0, Math.max(2, x1 - x0), h);
    ctx.strokeStyle = "#e6edf3";
    ctx.lineWidth = 1;
    ctx.strokeRect(Math.round(x0) + 0.5, 0.5, Math.max(2, x1 - x0 - 1), h - 1);
  }

  // ------------------------------------------------------------------ data
  async function fetchPeaks() {
    if (!state.info) return;
    const seq = ++state.reqSeq;
    if (state.abortCtrl) {
      try { state.abortCtrl.abort(); } catch (_) { /* noop */ }
    }
    const ctrl = new AbortController();
    state.abortCtrl = ctrl;
    const width = Math.max(200, Math.round(waveCanvas.clientWidth));
    const params = new URLSearchParams({
      start: String(state.start),
      end: String(state.end),
      width: String(width),
    });
    if (state.exact) params.set("exact", "1");
    loadingEl.classList.remove("hidden");
    try {
      const resp = await fetch("/api/peaks?" + params.toString(), { signal: ctrl.signal });
      const data = await resp.json();
      if (seq !== state.reqSeq) return; // a newer request superseded this one
      if (!data.ok) throw new Error(data.error || "查询失败");
      state.peaks = data;
      clearError();
      drawWave();
      updateStatus();
    } catch (err) {
      if (err.name === "AbortError") return;
      if (seq === state.reqSeq) showError(String(err.message || err));
    } finally {
      if (seq === state.reqSeq) loadingEl.classList.add("hidden");
    }
  }

  async function fetchMini() {
    const dur = duration();
    try {
      const resp = await fetch("/api/peaks?start=0&end=" + dur + "&width=1200");
      const data = await resp.json();
      if (data.ok) {
        state.mini = data;
        drawMini();
      }
    } catch (err) {
      showError("小地图加载失败: " + (err.message || err));
    }
  }

  // ------------------------------------------------------------- view state
  function syncRangeInputs(force) {
    if (!force && (document.activeElement === inStart || document.activeElement === inEnd)) return;
    inStart.value = state.start.toFixed(3);
    inEnd.value = state.end.toFixed(3);
  }

  function setView(start, end) {
    const dur = duration();
    let s = clamp(start, 0, dur);
    let e = clamp(end, 0, dur);
    if (e - s < MIN_WINDOW_SEC) {
      if (s > dur - MIN_WINDOW_SEC) s = dur - MIN_WINDOW_SEC;
      e = Math.min(dur, s + MIN_WINDOW_SEC);
      s = Math.max(0, e - MIN_WINDOW_SEC);
    }
    state.start = s;
    state.end = e;
    syncRangeInputs(true);
    drawMini();
    fetchPeaks();
  }

  function zoomAt(clientX, factor) {
    const rect = waveCanvas.getBoundingClientRect();
    const x = clamp(clientX - rect.left, 0, rect.width);
    const ratio = x / rect.width;
    const span = state.end - state.start;
    const dur = duration();
    const newSpan = clamp(span * factor, MIN_WINDOW_SEC, dur);
    const tAt = state.start + ratio * span;
    let newStart = tAt - ratio * newSpan;
    newStart = clamp(newStart, 0, dur - newSpan);
    setView(newStart, newStart + newSpan);
  }

  function panByPixels(dxPx) {
    const w = waveCanvas.clientWidth || 1;
    const span = state.end - state.start;
    const dt = (-dxPx / w) * span;
    const dur = duration();
    let s = clamp(state.start + dt, 0, Math.max(0, dur - span));
    state.start = s;
    state.end = s + span;
    syncRangeInputs();
    drawMini();
    fetchPeaks();
  }

  function updateStatus() {
    const q = state.peaks && state.peaks.query;
    stWindow.innerHTML =
      "窗口 <b>" + state.start.toFixed(3) + " – " + state.end.toFixed(3) +
      " s</b>（" + (state.end - state.start).toFixed(3) + " s）";
    if (q) {
      const framesPerCol = (q.end_frame - q.start_frame) / q.columns;
      stScale.innerHTML = "每列 <b>" + framesPerCol.toFixed(1) + "</b> 帧 · " +
        q.columns + " 列";
      if (q.mode === "cache") {
        const ms = (q.span / q.sample_rate) * 1000;
        stMode.innerHTML = "层级 <b>L" + q.level + "</b> · 桶 <b>" + q.span +
          "</b> 帧（" + ms.toFixed(2) + " ms）· 缓存";
        badgeEl.textContent = "缓存 L" + q.level + " · 桶 " + q.span + " 帧";
        badgeEl.classList.remove("warn");
      } else {
        stMode.innerHTML = "模式 <b>原始采样直读</b>（精确）";
        badgeEl.textContent = "原始采样 · 精确";
        badgeEl.classList.add("warn");
      }
    }
  }

  function updateCursorStatus(clientX) {
    const rect = waveCanvas.getBoundingClientRect();
    const x = clamp(clientX - rect.left, 0, rect.width);
    const t = state.start + (x / rect.width) * (state.end - state.start);
    stCursor.innerHTML = "光标 <b>" + t.toFixed(4) + " s</b>";
  }

  // ---------------------------------------------------------------- events
  waveCanvas.addEventListener("wheel", (e) => {
    e.preventDefault();
    if (state.wheelQueued) return;
    const ev = e;
    state.wheelQueued = requestAnimationFrame(() => {
      state.wheelQueued = null;
      const factor = Math.exp(ev.deltaY * 0.0012);
      zoomAt(ev.clientX, factor);
    });
  }, { passive: false });

  waveCanvas.addEventListener("pointerdown", (e) => {
    waveCanvas.setPointerCapture(e.pointerId);
    state.drag = { x: e.clientX, start: state.start, end: state.end, moved: false };
    waveCanvas.style.cursor = "grabbing";
  });

  waveCanvas.addEventListener("pointermove", (e) => {
    const rect = waveCanvas.getBoundingClientRect();
    state.cursorX = e.clientX - rect.left;
    updateCursorStatus(e.clientX);
    drawWave();
    if (state.drag) {
      const dx = e.clientX - state.drag.x;
      if (Math.abs(dx) > 2) state.drag.moved = true;
      const w = rect.width;
      const span = state.drag.end - state.drag.start;
      const dt = (-dx / w) * span;
      const dur = duration();
      const s = clamp(state.drag.start + dt, 0, Math.max(0, dur - span));
      state.start = s;
      state.end = s + span;
      syncRangeInputs();
      drawMini();
      fetchPeaks();
    }
  });

  function endDrag(e) {
    if (state.drag) {
      state.drag = null;
      waveCanvas.style.cursor = "crosshair";
      fetchPeaks(); // settle on the final position
    }
  }
  waveCanvas.addEventListener("pointerup", endDrag);
  waveCanvas.addEventListener("pointercancel", endDrag);
  waveCanvas.addEventListener("pointerleave", () => {
    if (!state.drag) {
      state.cursorX = null;
      stCursor.textContent = "时间 —";
      drawWave();
    }
  });
  waveCanvas.addEventListener("dblclick", (e) => zoomAt(e.clientX, 0.5));

  miniCanvas.addEventListener("pointerdown", (e) => {
    miniCanvas.setPointerCapture(e.pointerId);
    state.miniDrag = true;
    moveMini(e);
  });
  miniCanvas.addEventListener("pointermove", (e) => {
    if (state.miniDrag) moveMini(e);
  });
  miniCanvas.addEventListener("pointerup", () => { state.miniDrag = false; });
  miniCanvas.addEventListener("pointercancel", () => { state.miniDrag = false; });

  function miniTime(e) {
    const rect = miniCanvas.getBoundingClientRect();
    return clamp(((e.clientX - rect.left) / rect.width) * duration(), 0, duration());
  }
  function moveMini(e) {
    const t = miniTime(e);
    const span = state.end - state.start;
    const dur = duration();
    const s = clamp(t - span / 2, 0, Math.max(0, dur - span));
    state.start = s;
    state.end = s + span;
    syncRangeInputs(true);
    drawMini();
    fetchPeaks();
  }

  btnZoomIn.addEventListener("click", () => {
    zoomAt(waveCanvas.getBoundingClientRect().left + waveCanvas.clientWidth / 2, 0.5);
  });
  btnZoomOut.addEventListener("click", () => {
    zoomAt(waveCanvas.getBoundingClientRect().left + waveCanvas.clientWidth / 2, 2);
  });
  btnFit.addEventListener("click", () => setView(0, duration()));
  btnApply.addEventListener("click", () => {
    const s = parseFloat(inStart.value);
    const e = parseFloat(inEnd.value);
    if (!isFinite(s) || !isFinite(e)) { showError("请输入有效的起止秒数"); return; }
    setView(s, e);
  });
  [inStart, inEnd].forEach((el) =>
    el.addEventListener("keydown", (e) => { if (e.key === "Enter") btnApply.click(); })
  );
  chkExact.addEventListener("change", () => {
    state.exact = chkExact.checked;
    fetchPeaks();
  });

  window.addEventListener("keydown", (e) => {
    const tag = (document.activeElement && document.activeElement.tagName) || "";
    if (tag === "INPUT" || tag === "TEXTAREA") return;
    const span = state.end - state.start;
    const stepPan = span * (e.shiftKey ? 0.25 : 0.06);
    if (e.key === "ArrowLeft") { e.preventDefault(); panByPixels(stepPan * waveCanvas.clientWidth / span); }
    else if (e.key === "ArrowRight") { e.preventDefault(); panByPixels(-stepPan * waveCanvas.clientWidth / span); }
    else if (e.key === "+" || e.key === "=") { btnZoomIn.click(); }
    else if (e.key === "-" || e.key === "_") { btnZoomOut.click(); }
    else if (e.key === "Home") { btnFit.click(); }
  });

  let resizeTimer = null;
  const ro = new ResizeObserver(() => {
    drawWave();
    drawMini();
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(fetchPeaks, 120);
  });
  ro.observe(waveCanvas);
  ro.observe(miniCanvas);

  // ------------------------------------------------------------------ init
  async function init() {
    try {
      const resp = await fetch("/api/info");
      const data = await resp.json();
      if (!data.ok) throw new Error(data.error || "info failed");
      state.info = data;
      state.start = 0;
      state.end = data.wav.duration_sec;
      fileMetaEl.textContent =
        data.wav.name + " · " + data.wav.channels + "ch · " +
        data.wav.sample_rate + " Hz · " + data.wav.sampwidth * 8 +
        "bit · " + data.wav.frames + " frames · " +
        data.wav.duration_sec.toFixed(2) + " s";
      badgeEl.textContent = "缓存 " + data.cache.levels.length + " 级 · base " +
        data.cache.base_bucket + " 帧";
      syncRangeInputs(true);
      drawMini();
      drawWave();
      await Promise.all([fetchPeaks(), fetchMini()]);
      updateStatus();
    } catch (err) {
      fileMetaEl.textContent = "无法连接本地服务";
      showError("初始化失败: " + (err.message || err) +
        "\n请确认通过 `python3 -m wavecache.cli serve <wav>` 启动本页面。");
    }
  }

  init();
})();
