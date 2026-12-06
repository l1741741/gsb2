"""CSV / JSON 与自包含 Canvas 2D HTML 报告输出。

HTML 不依赖任何外部资源：内嵌候选数据与波形抽桶，可用阈值滑块预览
过滤效果、用查询窗（秒）在全片时间轴上定位并联动候选表与短音频。
"""
from __future__ import annotations

import csv
import json
from pathlib import Path

import numpy as np

from .detect import Candidate, DetectionResult

CANDIDATE_COLUMNS = [
    "cid", "hit_id", "onset_sample", "onset_time_s",
    "peak_sample", "peak_amplitude_int16", "peak_dbfs", "low_band_ratio",
    "onset_strength", "attack_value", "flux_value",
    "ref_score", "ref_id", "ref_score_2", "ref_id_2",
    "neg_score", "neg_id", "match_score",
    "source", "decision", "suppressed_by", "tags",
]

HIT_COLUMNS = [
    "hit_id", "cid", "onset_sample", "onset_time_s",
    "peak_sample", "peak_amplitude_int16", "peak_dbfs",
    "match_score", "onset_strength", "ref_score", "ref_id",
    "neg_score", "neg_id", "tags",
    "clip_file", "clip_start_sample", "clip_end_sample",
    "clip_start_time_s", "clip_end_time_s", "clip_samples",
    "lead_actual_s", "tail_actual_s",
    "shortened_at_start", "shortened_at_end",
    "overlap_with", "overlap_detail",
]


def _tags(c: Candidate) -> str:
    return ";".join(c.tags)


def write_candidates_csv(path: str | Path, result: DetectionResult) -> Path:
    path = Path(path)
    with path.open("w", newline="", encoding="utf-8-sig") as f:
        w = csv.writer(f)
        w.writerow(CANDIDATE_COLUMNS)
        for c in result.candidates:
            w.writerow([
                c.cid, c.hit_id, c.onset_sample, f"{c.onset_time_s:.6f}",
                c.peak_sample, c.peak_amplitude, f"{c.peak_dbfs:.2f}",
                f"{c.low_band_ratio:.3f}", f"{c.onset_strength:.3f}",
                f"{c.attack_value:.6f}", f"{c.flux_value:.4f}",
                f"{c.ref_score:.4f}", c.ref_id, f"{c.ref_score_2:.4f}", c.ref_id_2,
                f"{c.neg_score:.4f}", c.neg_id, f"{c.match_score:.4f}",
                c.source, c.decision, c.suppressed_by, _tags(c),
            ])
    return path


def write_hits_csv(path: str | Path, result: DetectionResult) -> Path:
    path = Path(path)
    sr = result.audio.sample_rate
    with path.open("w", newline="", encoding="utf-8-sig") as f:
        w = csv.writer(f)
        w.writerow(HIT_COLUMNS)
        for c in result.accepted:
            w.writerow([
                c.hit_id, c.cid, c.onset_sample, f"{c.onset_time_s:.6f}",
                c.peak_sample, c.peak_amplitude, f"{c.peak_dbfs:.2f}",
                f"{c.match_score:.4f}", f"{c.onset_strength:.3f}",
                f"{c.ref_score:.4f}", c.ref_id,
                f"{c.neg_score:.4f}", c.neg_id, _tags(c),
                c.clip_file, c.clip_start_sample, c.clip_end_sample,
                f"{c.clip_start_sample / sr:.6f}", f"{c.clip_end_sample / sr:.6f}",
                c.clip_end_sample - c.clip_start_sample,
                f"{(c.onset_sample - c.clip_start_sample) / sr:.4f}",
                f"{(c.clip_end_sample - c.onset_sample) / sr:.4f}",
                int(c.shortened_at_start), int(c.shortened_at_end),
                c.overlap_with, c.overlap_detail,
            ])
    return path


def write_threshold_compare_csv(path: str | Path, result: DetectionResult,
                                low: float, high: float) -> tuple[Path, dict]:
    """阈值前后对照：列出每个候选在两个阈值下是否通过、抬阈值后被谁过滤。"""
    lo, hi = sorted((float(low), float(high)))
    path = Path(path)
    n_low = n_high = n_filtered = 0
    with path.open("w", newline="", encoding="utf-8-sig") as f:
        w = csv.writer(f)
        w.writerow(["cid", "onset_sample", "onset_time_s", "match_score",
                    "ref_score", "neg_score", "decision_at_primary",
                    f"pass_threshold_{lo:.2f}", f"pass_threshold_{hi:.2f}",
                    "filtered_when_raising"])
        for c in result.candidates:
            p_lo = c.match_score >= lo
            p_hi = c.match_score >= hi
            n_low += p_lo
            n_high += p_hi
            filtered = p_lo and not p_hi
            n_filtered += filtered
            w.writerow([c.cid, c.onset_sample, f"{c.onset_time_s:.6f}",
                         f"{c.match_score:.4f}", f"{c.ref_score:.4f}",
                         f"{c.neg_score:.4f}", c.decision,
                         int(p_lo), int(p_hi), int(filtered)])
    summary = {"low": lo, "high": hi,
                "pass_low": n_low, "pass_high": n_high,
                "filtered_by_raise": n_filtered}
    return path, summary


def waveform_buckets(pcm: np.ndarray, n_buckets: int = 1400) -> list[list[float]]:
    """把 int16 波形抽成 n_buckets 个 [min,max] 归一化对，供 Canvas 绘制。"""
    n = pcm.shape[0]
    if n == 0:
        return []
    edges = np.linspace(0, n, n_buckets + 1).astype(np.int64)
    out = []
    for i in range(n_buckets):
        seg = pcm[edges[i]:edges[i + 1]]
        if seg.size == 0:
            out.append([0.0, 0.0])
        else:
            out.append([float(seg.min()) / 32768.0, float(seg.max()) / 32768.0])
    return out


def candidate_view(c: Candidate) -> dict:
    return {
        "cid": c.cid, "hit_id": c.hit_id,
        "onset_sample": c.onset_sample, "t": round(c.onset_time_s, 4),
        "peak_dbfs": round(c.peak_dbfs, 2),
        "onset_strength": round(c.onset_strength, 3),
        "ref_score": round(c.ref_score, 3), "ref_id": c.ref_id,
        "neg_score": round(c.neg_score, 3), "neg_id": c.neg_id,
        "score": round(c.match_score, 3), "source": c.source,
        "decision": c.decision, "suppressed_by": c.suppressed_by,
        "tags": c.tags,
        "clip_file": c.clip_file,
        "clip_start": c.clip_start_sample, "clip_end": c.clip_end_sample,
        "overlap_with": c.overlap_with,
    }


_HTML_TEMPLATE = """<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>__TITLE__</title>
<style>
:root { --bg:#0f172a; --card:#1e293b; --ink:#e2e8f0; --muted:#94a3b8;
        --green:#22c55e; --amber:#f59e0b; --red:#ef4444; --blue:#38bdf8;
        --line:#334155; }
* { box-sizing:border-box; }
body { margin:0; background:var(--bg); color:var(--ink);
       font:14px/1.5 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif; }
header { padding:20px 24px 8px; }
h1 { margin:0 0 4px; font-size:20px; }
.sub { color:var(--muted); font-size:13px; }
.wrap { padding:8px 24px 40px; }
.card { background:var(--card); border:1px solid var(--line); border-radius:12px;
        padding:16px 18px; margin:16px 0; }
.card h2 { font-size:16px; margin:0 0 2px; }
.meta { color:var(--muted); font-size:12px; margin-bottom:10px; }
.badges { margin:6px 0 10px; }
.badge { display:inline-block; padding:2px 8px; border-radius:999px; font-size:12px;
         margin:0 6px 4px 0; border:1px solid var(--line); }
.badge.review { background:#422006; border-color:#b45309; color:#fcd34d; }
.badge.ok { background:#052e16; border-color:#15803d; color:#86efac; }
.controls { display:flex; flex-wrap:wrap; gap:14px; align-items:center; margin:8px 0 10px; }
.controls label { font-size:13px; color:var(--muted); }
input[type=range] { width:220px; vertical-align:middle; }
input[type=number] { width:84px; background:#0b1220; color:var(--ink);
        border:1px solid var(--line); border-radius:6px; padding:4px 6px; }
button { background:#2563eb; color:#fff; border:0; border-radius:6px;
         padding:5px 12px; cursor:pointer; font-size:13px; }
button.ghost { background:#334155; }
canvas { width:100%; height:190px; display:block; border-radius:8px;
         background:#0b1220; border:1px solid var(--line); cursor:crosshair; }
.counts { font-size:13px; color:var(--muted); margin:8px 0; }
.counts b { color:var(--ink); }
table { width:100%; border-collapse:collapse; margin-top:10px; font-size:12.5px; }
th, td { padding:5px 7px; border-bottom:1px solid var(--line); text-align:right;
         white-space:nowrap; }
th:first-child, td:first-child, th:nth-child(2), td:nth-child(2) { text-align:left; }
th { color:var(--muted); font-weight:600; position:sticky; top:0; background:var(--card); }
tr:hover td { background:#243349; }
.tag { padding:1px 6px; border-radius:4px; font-size:11px; margin-right:3px;
       background:#422006; color:#fcd34d; border:1px solid #92400e; }
.dec-accepted { color:#86efac; font-weight:600; }
.dec-filtered_threshold { color:#94a3b8; }
.dec-suppressed_gap { color:#fbbf24; }
audio { height:26px; max-width:170px; }
details { margin-top:8px; }
summary { cursor:pointer; color:var(--blue); }
.legend span { display:inline-block; margin-right:14px; font-size:12px; color:var(--muted); }
.dot { display:inline-block; width:10px; height:10px; border-radius:2px; margin-right:4px;
       vertical-align:-1px; }
</style>
</head>
<body>
<header>
  <h1>snaremark 离线军鼓标点 · 时间线对照报告</h1>
  <div class="sub">坐标均为源文件全片采样号 / 秒；CSV 与 clips/ 短音频边界和本图一致。滑块仅按融合分预览阈值过滤，正式结果以 CSV / manifest 为准。</div>
</header>
<div class="wrap" id="root"></div>
<script>
const REPORT = __DATA__;
const esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
function fmt(n, d=3){ return Number(n).toFixed(d); }
function mountCard(view, idx){
  const card = document.createElement("section"); card.className = "card";
  const p = view.params || {};
  const refBadges = (view.reference_tags||[]).map(t =>
    `<span class="badge review">参考告警: ${esc(t)}</span>`).join("");
  const infoBadges = (view.reference_info||[]).map(t =>
    `<span class="badge ok">参考信息: ${esc(t)}</span>`).join("");
  card.innerHTML = `
    <h2>${esc(view.title)}</h2>
    <div class="meta">${esc(view.source_name)} · ${view.sr} Hz · 时长 ${fmt(view.duration_s,2)}s ·
      工作区间 ${view.range ? view.range[0] : 0}–${view.range[1] ?? view.n_samples} 样本 ·
      阈值 ${p.threshold} · 最小间隔 ${p.min_gap}s · 前导 ${p.lead}s / 尾长 ${p.tail}s</div>
    <div class="badges">
      <span class="badge ok">候选 ${view.candidates.length}</span>
      <span class="badge ok">接受 ${view.summary.accepted}</span>
      <span class="badge">阈值过滤 ${view.summary.filtered}</span>
      <span class="badge">间隔抑制 ${view.summary.suppressed}</span>
      <span class="badge review">人工回听标签 ${view.summary.review}</span>
      ${refBadges}${infoBadges}
    </div>
    <div class="controls">
      <label>阈值预览 <input type="range" min="0" max="100" value="${Math.round((p.threshold ?? 0.5)*100)}" id="thr${idx}">
        <b id="thrVal${idx}">${fmt(p.threshold ?? 0.5,2)}</b></label>
      <label>查询窗(秒) <input type="number" id="q0${idx}" step="0.01" min="0" placeholder="起">
        – <input type="number" id="q1${idx}" step="0.01" min="0" placeholder="止"></label>
      <button id="qApply${idx}">定位</button>
      <button class="ghost" id="qClear${idx}">清除窗口</button>
    </div>
    <canvas id="cv${idx}"></canvas>
    <div class="counts" id="counts${idx}"></div>
    <div class="legend">
      <span><i class="dot" style="background:#22c55e"></i>接受打点 / 导出片段范围</span>
      <span><i class="dot" style="background:#f59e0b"></i>最小间隔抑制</span>
      <span><i class="dot" style="background:#94a3b8"></i>阈值过滤</span>
      <span><i class="dot" style="background:#facc15;outline:1px solid #facc15"></i>回听标签</span>
      <span><i class="dot" style="background:rgba(56,189,248,.35)"></i>查询窗</span>
    </div>
    <details open><summary>候选明细表（含短音频回听）</summary>
    <table><thead><tr>
      <th>ID</th><th>时间(s)</th><th>采样号</th><th>融合分</th><th>起音</th><th>正参考</th><th>负参考</th>
      <th>本地峰值dB</th><th>决策</th><th>标签</th><th>短音频</th>
    </tr></thead><tbody id="tb${idx}"></tbody></table></details>`;
  document.getElementById("root").appendChild(card);
  const cv = card.querySelector(`#cv${idx}`), ctx = cv.getContext("2d");
  const thr = card.querySelector(`#thr${idx}`), thrVal = card.querySelector(`#thrVal${idx}`);
  const q0 = card.querySelector(`#q0${idx}`), q1 = card.querySelector(`#q1${idx}`);
  let query = null;
  function resize(){
    const dpr = window.devicePixelRatio || 1;
    const w = cv.clientWidth, h = cv.clientHeight;
    cv.width = Math.round(w*dpr); cv.height = Math.round(h*dpr);
    ctx.setTransform(dpr,0,0,dpr,0,0); draw();
  }
  function draw(){
    const W = cv.clientWidth, H = cv.clientHeight;
    ctx.clearRect(0,0,W,H);
    const n = view.n_samples, dur = view.duration_s;
    const X = s => (s/n)*W;
    // 波形抽桶
    ctx.strokeStyle = "rgba(148,163,184,.55)"; ctx.lineWidth = 1;
    ctx.beginPath();
    const wave = view.wave || [];
    for (let i=0;i<wave.length;i++){
      const x = (i/wave.length)*W;
      const [lo,hi] = wave[i];
      ctx.moveTo(x, H/2 - hi*H*0.42); ctx.lineTo(x, H/2 - lo*H*0.42);
    }
    ctx.stroke();
    // 导出片段范围
    for (const c of view.candidates){
      if (c.decision!=="accepted" || !c.clip_end) continue;
      ctx.fillStyle = "rgba(34,197,94,.10)";
      ctx.fillRect(X(c.clip_start), 0, Math.max(1,X(c.clip_end-c.clip_start)), H);
      ctx.strokeStyle = "rgba(34,197,94,.35)";
      ctx.strokeRect(X(c.clip_start), 1, Math.max(1,X(c.clip_end-c.clip_start)), H-2);
    }
    // 查询窗
    if (query){
      const a = X(query[0]*view.sr), b = X(query[1]*view.sr);
      ctx.fillStyle = "rgba(56,189,248,.18)"; ctx.fillRect(a,0,b-a,H);
      ctx.strokeStyle = "#38bdf8"; ctx.beginPath();
      ctx.moveTo(a,0); ctx.lineTo(a,H); ctx.moveTo(b,0); ctx.lineTo(b,H); ctx.stroke();
    }
    // 候选标记
    const T = parseFloat(thr.value)/100;
    for (const c of view.candidates){
      const x = X(c.onset_sample);
      const pass = c.score >= T;
      let color = "#94a3b8";
      if (c.decision==="accepted") color = pass ? "#22c55e" : "#ef4444";
      else if (c.decision==="suppressed_gap") color = "#f59e0b";
      else color = pass ? "#64748b" : "#ef4444";
      ctx.strokeStyle = color; ctx.globalAlpha = pass ? 0.95 : 0.55;
      ctx.lineWidth = c.decision==="accepted" ? 2 : 1;
      ctx.beginPath(); ctx.moveTo(x, 6); ctx.lineTo(x, H-6); ctx.stroke();
      ctx.globalAlpha = 1;
      ctx.fillStyle = color;
      ctx.beginPath(); ctx.moveTo(x,2); ctx.lineTo(x-4,10); ctx.lineTo(x+4,10); ctx.closePath(); ctx.fill();
      if ((c.tags||[]).some(t=>t.startsWith("review"))){
        ctx.strokeStyle = "#facc15"; ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.arc(x, 14, 5, 0, Math.PI*2); ctx.stroke();
      }
    }
    // 时间轴刻度
    ctx.fillStyle = "#94a3b8"; ctx.font = "11px sans-serif"; ctx.textAlign = "center";
    for (let s=0; s<=Math.floor(dur); s+= Math.max(1, Math.round(dur/8))){
      const x = (s/dur)*W; ctx.fillText(s+"s", x, H-2);
    }
    updateCounts(T);
  }
  function updateCounts(T){
    let pass=0, inWin=0;
    for (const c of view.candidates){ if (c.score>=T) pass++;
      if (query && c.t>=query[0] && c.t<=query[1]) inWin++; }
    card.querySelector(`#counts${idx}`).innerHTML =
      `阈值 <b>${fmt(T,2)}</b> 下按融合分通过 <b>${pass}</b> / ${view.candidates.length} 个候选` +
      (query ? `；查询窗 ${fmt(query[0],2)}–${fmt(query[1],2)}s 内 <b>${inWin}</b> 个` : "");
  }
  function renderTable(){
    const tb = card.querySelector(`#tb${idx}`);
    const T = parseFloat(thr.value)/100;
    const rows = view.candidates.filter(c => !query || (c.t>=query[0] && c.t<=query[1]));
    tb.innerHTML = rows.map(c => {
      const tags = (c.tags||[]).map(t=>`<span class="tag">${esc(t)}</span>`).join("");
      const audio = c.clip_file ? `<audio controls preload="none" src="${esc(view.clip_prefix||"")}${esc(c.clip_file)}"></audio>` : "";
      return `<tr>
        <td>${esc(c.cid)}${c.hit_id?` / <b>${esc(c.hit_id)}</b>`:""}</td>
        <td>${fmt(c.t,3)}</td><td>${c.onset_sample}</td>
        <td>${fmt(c.score)}</td><td>${fmt(c.onset_strength,2)}</td>
        <td>${fmt(c.ref_score,2)}<br><span class="sub">${esc(c.ref_id)}</span></td>
        <td>${fmt(c.neg_score,2)}<br><span class="sub">${esc(c.neg_id)}</span></td>
        <td>${fmt(c.peak_dbfs,1)}</td>
        <td class="dec-${c.decision}">${esc(c.decision)}${c.suppressed_by?` ←${esc(c.suppressed_by)}`:""}</td>
        <td>${tags}</td><td>${audio}</td></tr>`;
    }).join("") || `<tr><td colspan="11" style="text-align:center;color:var(--muted)">窗口内无候选</td></tr>`;
  }
  thr.addEventListener("input", ()=>{ thrVal.textContent = fmt(parseFloat(thr.value)/100,2); draw(); renderTable(); });
  card.querySelector(`#qApply${idx}`).addEventListener("click", ()=>{
    const a = parseFloat(q0.value), b = parseFloat(q1.value);
    if (isNaN(a)||isNaN(b)||b<=a){ alert("请输入有效的查询窗起止秒数（止 > 起）"); return; }
    query = [a,b]; draw(); renderTable();
  });
  card.querySelector(`#qClear${idx}`).addEventListener("click", ()=>{
    query=null; q0.value=""; q1.value=""; draw(); renderTable();
  });
  window.addEventListener("resize", resize);
  resize(); renderTable();
}
REPORT.views.forEach(mountCard);
</script>
</body>
</html>
"""


def render_html(views: list[dict], title: str = "snaremark 检测报告") -> str:
    payload = {"views": views}
    data = json.dumps(payload, ensure_ascii=False).replace("</", "<\\/")
    return _HTML_TEMPLATE.replace("__TITLE__", title).replace("__DATA__", data)


def write_html(path: str | Path, views: list[dict],
               title: str = "snaremark 检测报告") -> Path:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(render_html(views, title), encoding="utf-8")
    return path


def build_view(result: DetectionResult, *, clip_prefix: str = "",
               reference_tags: list[str] | None = None,
               reference_info: list[str] | None = None) -> dict:
    p = result.params
    return {
        "title": Path(result.audio.path).stem,
        "source_name": Path(result.audio.path).name,
        "sr": result.audio.sample_rate,
        "n_samples": result.audio.n_samples,
        "duration_s": result.audio.duration_s,
        "range": list(result.range_samples),
        "clip_prefix": clip_prefix,
        "params": p.to_dict(),
        "reference_tags": reference_tags if reference_tags is not None
                          else result.reference_tags,
        "reference_info": reference_info if reference_info is not None
                           else getattr(result, "reference_info", []),
        "summary": {
            "accepted": len(result.accepted),
            "filtered": sum(1 for c in result.candidates if c.decision == "filtered_threshold"),
            "suppressed": sum(1 for c in result.candidates if c.decision == "suppressed_gap"),
            "review": sum(1 for c in result.candidates if c.tags),
        },
        "wave": waveform_buckets(result.audio.pcm),
        "candidates": [candidate_view(c) for c in result.candidates],
    }
