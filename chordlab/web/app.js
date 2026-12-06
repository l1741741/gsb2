/* chordlab 报告交互：滑块重分段、时间轴、逐帧排序表、原曲区段试听。
   本文件与 segment.js 一起被内联进 report.html（同一 module 作用域），
   DATA 由 Python 注入：{ meta, intervals, trace, cut_manifest }。 */

const CAT_COLORS = {
  chord: "#2563eb",
  ambiguous: "#d97706",
  insufficient: "#7c3aed",
  single: "#059669",
  silence: "#9ca3af",
};
const CAT_ORDER = ["chord", "ambiguous", "insufficient", "single", "silence"];
const CAT_ZH = {
  chord: "稳定和弦", ambiguous: "两个近似候选", insufficient: "证据不足",
  single: "只有单音", silence: "静音",
};
const CONF_ZH = { high: "高置信", medium: "中置信", low: "低置信" };

function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
function fmtClock(sec) {
  if (sec == null || isNaN(sec)) return "--:--";
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  return `${String(m).padStart(2, "0")}:${s.toFixed(2).padStart(5, "0")}`;
}
function fmtSamples(n) { return Number(n).toLocaleString("en-US"); }

const cutsById = new Map();
(DATA.cut_manifest?.cuts || []).forEach((c) => cutsById.set(c.interval_id, c.file));

// ---------- 区间卡片 ----------
function candidateBars(iv) {
  const max = Math.max(...iv.candidates.map((c) => c.score), 1e-6);
  return `<ul class="cand-list">${iv.candidates.slice(0, 5).map((c) => `
    <li>
      <span class="cname" title="${esc(c.display)} ${c.key}">${esc(c.display)}</span>
      <span class="bar"><i style="width:${Math.max(2, (c.score / max) * 100).toFixed(1)}%"></i></span>
      <span class="cand-score">${c.score.toFixed(3)}</span>
    </li>`).join("")}</ul>`;
}

function pcLineHtml(iv) {
  const pcs = iv.top_pitch_classes || iv.top_pcs || [];
  if (!pcs.length) return "";
  const chips = pcs.map((p) =>
    `<span class="pc-chip"><b>${esc(p.pc)}</b> ${(p.share * 100).toFixed(0)}%</span>`).join("");
  return `<div class="pc-line"><span class="pc-title">音名证据：</span>${chips}</div>`;
}

function cardHtml(iv, interactive) {
  const cutFile = cutsById.get(iv.id);
  const badges = [
    `<span class="badge cat cat-${iv.category}">${esc(iv.category_zh || CAT_ZH[iv.category])}</span>`,
    `<span class="badge conf-${iv.confidence}">${CONF_ZH[iv.confidence] || iv.confidence}</span>`,
  ];
  if (!iv.stable) badges.push(`<span class="badge stable-no">短于稳定时长</span>`);
  let audio = "";
  if (cutFile && !interactive) {
    audio = `<div class="audio-block"><audio controls preload="none" src="${encodeURI(cutFile)}"></audio></div>`;
  }
  audio += `<button class="btn range-btn" data-play-range data-start="${iv.start_s}" data-end="${iv.end_s}">
    ▶ 在原曲中试听 ${fmtClock(iv.start_s)}–${fmtClock(iv.end_s)}</button>`;
  const alt = iv.alternative_display
    ? `<div class="alt-line">⚠ 近似候选：${esc(iv.alternative_display)}（分差 ${iv.score_gap}）</div>` : "";
  const bass = iv.bass_note
    ? `<div class="bass-box">
         <div class="blabel">听到的最低有效音（独立于推断根音）</div>
         <div class="bnote">${esc(iv.bass_note)} <span style="font-size:13px;color:var(--muted)">MIDI ${iv.bass_midi}</span></div>
         <div class="bmeta">帧一致率 ${(iv.bass_consistency * 100).toFixed(0)}% · ${iv.bass_vote_frames} 帧投票</div>
       </div>`
    : `<div class="bass-box"><div class="blabel">听到的最低有效音</div><div class="bnote" style="font-size:15px">无确认低音</div></div>`;
  return `
  <div class="iv-card cat-${iv.category}" id="card-${iv.id}">
    <div class="iv-grid">
      <div>
        <div class="iv-id">${esc(iv.id)}</div>
        <div class="iv-time">${fmtClock(iv.start_s)} → ${fmtClock(iv.end_s)}（${iv.duration_s.toFixed(2)}s）</div>
        <div class="iv-samples">采样 ${fmtSamples(iv.start_sample)}–${fmtSamples(iv.end_sample)}</div>
        <div class="badges">${badges.join("")}</div>
      </div>
      <div class="iv-main">
        <p class="label-big">${esc(iv.primary_display)}</p>
        ${alt}
        ${candidateBars(iv)}
        ${pcLineHtml(iv)}
        <ul class="hints">${(iv.hints || []).map((h) => `<li>${esc(h)}</li>`).join("")}</ul>
      </div>
      <div>
        ${bass}
        ${audio}
      </div>
    </div>
  </div>`;
}

function sectionsHtml(intervals, interactive) {
  return CAT_ORDER.map((cat) => {
    const list = intervals.filter((iv) => iv.category === cat);
    if (!list.length) return "";
    return `<section class="group" data-cat="${cat}">
      <h2>${CAT_ZH[cat]} <span class="count-pill">${list.length}</span></h2>
      ${list.map((iv) => cardHtml(iv, interactive)).join("")}
    </section>`;
  }).join("");
}

function renderCounts(intervals) {
  const box = document.getElementById("summaryCards");
  if (!box) return;
  box.innerHTML = CAT_ORDER.map((cat) => {
    const n = intervals.filter((iv) => iv.category === cat).length;
    return `<div class="sum-card" data-cat="${cat}"><div class="n">${n}</div><div class="t">${CAT_ZH[cat]}</div></div>`;
  }).join("") + `<div class="sum-card" data-cat="chord"><div class="n">${intervals.filter((i) => i.stable).length}</div><div class="t">达最短稳定时长</div></div>`;
}

// ---------- 时间轴画布 ----------
function drawTimeline(intervals) {
  const canvas = document.getElementById("timeline");
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  const dpr = window.devicePixelRatio || 1;
  const W = canvas.clientWidth;
  const H = 150;
  canvas.width = Math.round(W * dpr);
  canvas.height = H * dpr;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  const dur = DATA.meta.duration_s || DATA.trace.frames.at(-1)?.t || 1;
  const padL = 8, padR = 8;
  const xOf = (t) => padL + (t / dur) * (W - padL - padR);

  // 秒刻度
  ctx.strokeStyle = "#eef0f3";
  ctx.fillStyle = "#9ca3af";
  ctx.font = "10px ui-monospace, Menlo, monospace";
  ctx.textAlign = "center";
  const step = dur > 20 ? 2 : dur > 8 ? 1 : 0.5;
  for (let t = 0; t <= dur + 1e-6; t += step) {
    const x = xOf(t);
    ctx.beginPath(); ctx.moveTo(x, 26); ctx.lineTo(x, H - 18); ctx.stroke();
    ctx.fillText(`${t.toFixed(step < 1 ? 1 : 0)}s`, x, H - 6);
  }

  const laneY = 40, laneH = 58;
  // 轨道底
  ctx.fillStyle = "#f3f4f6";
  roundRect(ctx, padL, laneY, W - padL - padR, laneH, 8); ctx.fill();

  for (const iv of intervals) {
    const x0 = xOf(iv.start_s);
    const x1 = xOf(iv.end_s);
    const w = Math.max(2, x1 - x0);
    ctx.fillStyle = CAT_COLORS[iv.category] || "#6b7280";
    ctx.globalAlpha = iv.stable ? 0.92 : 0.55;
    roundRect(ctx, x0, laneY + 6, w, laneH - 12, 6); ctx.fill();
    ctx.globalAlpha = 1;
    // 低音标记
    if (iv.bass_note) {
      ctx.fillStyle = "#111827";
      ctx.beginPath();
      ctx.arc(x0 + Math.min(14, w / 2), laneY + laneH - 12, 3.2, 0, Math.PI * 2);
      ctx.fill();
    }
    if (w > 46) {
      ctx.fillStyle = "#fff";
      ctx.font = "600 11px -apple-system, PingFang SC, sans-serif";
      ctx.textAlign = "left";
      const txt = iv.primary_display.length > 14 ? iv.primary_display.slice(0, 13) + "…" : iv.primary_display;
      ctx.fillText(txt, x0 + 8, laneY + 26);
      if (iv.bass_note && w > 70) {
        ctx.font = "10px ui-monospace, Menlo, monospace";
        ctx.fillText(`♩${iv.bass_note}`, x0 + 8, laneY + 44);
      }
    }
  }
  // 悬停/点击映射
  canvas._xOf = xOf;
  canvas._dur = dur;
  canvas._intervals = intervals;
}

function roundRect(ctx, x, y, w, h, r) {
  r = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

// ---------- 逐帧原始排序表 ----------
function renderFrameTable(filterText = "") {
  const host = document.getElementById("frameTableBody");
  if (!host) return;
  const q = filterText.trim().toLowerCase();
  const rows = DATA.trace.frames.map((f) => {
    const ranked = f.sc.map((s, i) => [CHORD_KEYS[i], s])
      .sort((a, b) => (b[1] - a[1]) || CHORD_KEYS.indexOf(a[0]) - CHORD_KEYS.indexOf(b[0]));
    const top3 = ranked.slice(0, 3).map(([k, s]) => `${labelShort(k)} ${s.toFixed(2)}`).join(" / ");
    const active = f.active.map(midiToName).join(" ") || "—";
    const bass = f.bass !== null && f.bass !== undefined ? midiToName(f.bass) : "—";
    const state = f.db < DATA.meta.parameters.silence_db ? "静音"
      : f.active.length <= 1 ? "单音" : f.active.length === 0 ? "无键音" : "和弦";
    return { f, top3, active, bass, state, hay: `${f.t} ${state} ${active} ${bass} ${top3}`.toLowerCase() };
  }).filter((r) => !q || r.hay.includes(q));
  host.innerHTML = rows.slice(0, 1200).map((r) => `
    <tr>
      <td>${r.f.t.toFixed(2)}</td>
      <td>${r.f.db.toFixed(1)}</td>
      <td>${r.state}</td>
      <td>${esc(r.active)}</td>
      <td><b>${esc(r.bass)}</b></td>
      <td>${esc(r.top3)}</td>
    </tr>`).join("") + (rows.length > 1200 ? `<tr><td colspan="6">仅显示前 1200 行（共 ${rows.length} 行）</td></tr>` : "");
  document.getElementById("frameCount").textContent = `共 ${rows.length} 帧`;
}

// ---------- 原曲区段试听 ----------
const sourceAudio = document.getElementById("sourceAudio");
let rangeEnd = null;
document.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-play-range]");
  if (!btn || !sourceAudio) return;
  const start = parseFloat(btn.dataset.start);
  const end = parseFloat(btn.dataset.end);
  try {
    sourceAudio.currentTime = start;
  } catch (_) {}
  rangeEnd = end;
  sourceAudio.play().catch(() => {});
});
if (sourceAudio) {
  sourceAudio.addEventListener("timeupdate", () => {
    if (rangeEnd !== null && sourceAudio.currentTime >= rangeEnd) {
      sourceAudio.pause();
      rangeEnd = null;
    }
  });
}

// 时间轴点击试听
const tlCanvas = document.getElementById("timeline");
if (tlCanvas) {
  tlCanvas.addEventListener("click", (e) => {
    const rect = tlCanvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const t = ((x - 8) / (rect.width - 16)) * tlCanvas._dur;
    const iv = (tlCanvas._intervals || []).find((i) => t >= i.start_s && t <= i.end_s);
    if (iv) {
      sourceAudio.currentTime = iv.start_s;
      rangeEnd = iv.end_s;
      sourceAudio.play().catch(() => {});
    }
  });
}

// ---------- 滑块交互重分段 ----------
function readOpts() {
  return {
    minStableMs: parseFloat(document.getElementById("slMinStable").value),
    margin: parseFloat(document.getElementById("slMargin").value),
    evidenceMin: parseFloat(document.getElementById("slEvidence").value),
  };
}
function syncLabels() {
  document.getElementById("outMinStable").textContent = `${document.getElementById("slMinStable").value} ms`;
  document.getElementById("outMargin").textContent = parseFloat(document.getElementById("slMargin").value).toFixed(3);
  document.getElementById("outEvidence").textContent = parseFloat(document.getElementById("slEvidence").value).toFixed(2);
}
let rerenderTimer = null;
function rerunSegmentation() {
  const opts = readOpts();
  const ivs = segmentFromTrace(DATA.trace, opts);
  document.getElementById("sections").innerHTML = sectionsHtml(ivs, true);
  renderCounts(ivs);
  drawTimeline(ivs);
  document.getElementById("liveNote").textContent =
    "当前为滑块参数下的浏览器端即时预览（基于逐帧证据重分段）；权威区间表以 CLI 导出的 CSV/JSON 为准。";
}
["slMinStable", "slMargin", "slEvidence"].forEach((id) => {
  const el = document.getElementById(id);
  el.addEventListener("input", () => {
    syncLabels();
    clearTimeout(rerenderTimer);
    rerenderTimer = setTimeout(rerunSegmentation, 120);
  });
});
document.getElementById("btnReset").addEventListener("click", () => {
  const p = DATA.meta.parameters;
  document.getElementById("slMinStable").value = p.min_stable_ms;
  document.getElementById("slMargin").value = p.margin;
  document.getElementById("slEvidence").value = p.evidence_min;
  syncLabels();
  document.getElementById("sections").innerHTML = sectionsHtml(DATA.intervals, false);
  renderCounts(DATA.intervals);
  drawTimeline(DATA.intervals);
  document.getElementById("liveNote").textContent = "已恢复为 CLI 导出时使用的参数与服务端渲染结果。";
});
document.getElementById("frameFilter").addEventListener("input", (e) => renderFrameTable(e.target.value));

// ---------- 初始化 ----------
syncLabels();
renderCounts(DATA.intervals);
drawTimeline(DATA.intervals);
renderFrameTable("");
let resizeTimer = null;
window.addEventListener("resize", () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => drawTimeline((tlCanvas && tlCanvas._intervals) || DATA.intervals), 150);
});
