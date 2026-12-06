"""生成自包含 HTML 核听报告（内联 CSS/JS/数据；切样 WAV 与 source.wav 为外部文件）。"""

from __future__ import annotations

import html
import json
import os
from pathlib import Path
from typing import Any, Dict, List, Optional

from .segment import CATEGORY_LABELS_ZH

WEB_DIR = Path(__file__).resolve().parent / "web"

CAT_COLORS = {
    "chord": "#2563eb",
    "ambiguous": "#d97706",
    "insufficient": "#7c3aed",
    "single": "#059669",
    "silence": "#9ca3af",
}
CAT_ORDER = ["chord", "ambiguous", "insufficient", "single", "silence"]
CONF_ZH = {"high": "高置信", "medium": "中置信", "low": "低置信"}


def _esc(s: Any) -> str:
    return html.escape("" if s is None else str(s), quote=True)


def _fmt_clock(sec: float) -> str:
    m = int(sec // 60)
    s = sec - m * 60
    return f"{m:02d}:{s:05.2f}"


def _candidate_bars_py(iv: Dict[str, Any]) -> str:
    cands = iv.get("candidates", [])[:5]
    max_score = max((c["score"] for c in cands), default=1e-6) or 1e-6
    items = []
    for c in cands:
        width = max(2.0, c["score"] / max_score * 100.0)
        items.append(
            f'<li><span class="cname" title="{_esc(c["display"])} {_esc(c["key"])}">'
            f'{_esc(c["display"])}</span>'
            f'<span class="bar"><i style="width:{width:.1f}%"></i></span>'
            f'<span class="cand-score">{c["score"]:.3f}</span></li>'
        )
    return f'<ul class="cand-list">{"".join(items)}</ul>'


def _pc_line_py(iv: Dict[str, Any]) -> str:
    pcs = iv.get("top_pitch_classes") or []
    if not pcs:
        return ""
    chips = "".join(
        f'<span class="pc-chip"><b>{_esc(p["pc"])}</b> {p["share"] * 100:.0f}%</span>'
        for p in pcs
    )
    return f'<div class="pc-line"><span class="pc-title">音名证据：</span>{chips}</div>'


def _card_py(iv: Dict[str, Any], cut_file: Optional[str]) -> str:
    badges = [
        f'<span class="badge cat cat-{iv["category"]}">{_esc(iv.get("category_zh", CATEGORY_LABELS_ZH.get(iv["category"])))}</span>',
        f'<span class="badge conf-{iv["confidence"]}">{CONF_ZH.get(iv["confidence"], iv["confidence"])}</span>',
    ]
    if not iv.get("stable"):
        badges.append('<span class="badge stable-no">短于稳定时长</span>')

    audio = ""
    if cut_file:
        audio += (
            f'<div class="audio-block"><audio controls preload="none" '
            f'src="{_esc(cut_file)}"></audio></div>'
        )
    audio += (
        f'<button class="btn range-btn" data-play-range '
        f'data-start="{iv["start_s"]}" data-end="{iv["end_s"]}">'
        f'▶ 在原曲中试听 {_fmt_clock(iv["start_s"])}–{_fmt_clock(iv["end_s"])}</button>'
    )

    alt = ""
    if iv.get("alternative_display"):
        alt = (
            f'<div class="alt-line">⚠ 近似候选：{_esc(iv["alternative_display"])}'
            f'（分差 {iv.get("score_gap")}）</div>'
        )

    if iv.get("bass_note"):
        bass = (
            '<div class="bass-box">'
            '<div class="blabel">听到的最低有效音（独立于推断根音）</div>'
            f'<div class="bnote">{_esc(iv["bass_note"])} '
            f'<span style="font-size:13px;color:var(--muted)">MIDI {iv.get("bass_midi")}</span></div>'
            f'<div class="bmeta">帧一致率 {iv.get("bass_consistency", 0) * 100:.0f}% · '
            f'{iv.get("bass_vote_frames", 0)} 帧投票</div></div>'
        )
    else:
        bass = (
            '<div class="bass-box"><div class="blabel">听到的最低有效音</div>'
            '<div class="bnote" style="font-size:15px">无确认低音</div></div>'
        )

    hints = "".join(f"<li>{_esc(h)}</li>" for h in iv.get("hints", []))
    return f"""
  <div class="iv-card cat-{iv['category']}" id="card-{iv['id']}">
    <div class="iv-grid">
      <div>
        <div class="iv-id">{_esc(iv['id'])}</div>
        <div class="iv-time">{_fmt_clock(iv['start_s'])} → {_fmt_clock(iv['end_s'])}（{iv['duration_s']:.2f}s）</div>
        <div class="iv-samples">采样 {iv['start_sample']:,}–{iv['end_sample']:,}</div>
        <div class="badges">{''.join(badges)}</div>
      </div>
      <div class="iv-main">
        <p class="label-big">{_esc(iv['primary_display'])}</p>
        {alt}
        {_candidate_bars_py(iv)}
        {_pc_line_py(iv)}
        <ul class="hints">{hints}</ul>
      </div>
      <div>{bass}{audio}</div>
    </div>
  </div>"""


def _sections_py(result: Dict[str, Any], cuts_by_id: Dict[str, str]) -> str:
    intervals = result["intervals"]
    out = []
    for cat in CAT_ORDER:
        lst = [iv for iv in intervals if iv["category"] == cat]
        if not lst:
            continue
        cards = "".join(_card_py(iv, cuts_by_id.get(iv["id"])) for iv in lst)
        out.append(
            f'<section class="group" data-cat="{cat}"><h2>'
            f'{CATEGORY_LABELS_ZH[cat]} <span class="count-pill">{len(lst)}</span></h2>'
            f'{cards}</section>'
        )
    return "".join(out)


def _summary_py(result: Dict[str, Any]) -> str:
    intervals = result["intervals"]
    cards = []
    for cat in CAT_ORDER:
        n = sum(1 for iv in intervals if iv["category"] == cat)
        cards.append(
            f'<div class="sum-card" data-cat="{cat}"><div class="n">{n}</div>'
            f'<div class="t">{CATEGORY_LABELS_ZH[cat]}</div></div>'
        )
    n_stable = sum(1 for iv in intervals if iv.get("stable"))
    cards.append(
        f'<div class="sum-card" data-cat="chord"><div class="n">{n_stable}</div>'
        f'<div class="t">达最短稳定时长</div></div>'
    )
    return "".join(cards)


def _cuts_table_py(cut_manifest: Optional[Dict[str, Any]]) -> str:
    if not cut_manifest or not cut_manifest.get("cuts"):
        return '<p class="empty-note">本次没有导出切样（可能全部为静音区间或使用了 --no-cuts）。</p>'
    rows = []
    for c in cut_manifest["cuts"]:
        clamp = []
        if c["clamped_head"]:
            clamp.append("开头截断")
        if c["clamped_tail"]:
            clamp.append("结尾截断")
        clamp_txt = "、".join(clamp) if clamp else "未触首尾"
        rows.append(
            "<tr>"
            f'<td>{_esc(c["interval_id"])}</td>'
            f'<td><a href="{_esc(c["file"])}" target="_blank">{_esc(os.path.basename(c["file"]))}</a></td>'
            f'<td class="mono">{c["requested_start_sample"]:,} – {c["requested_end_sample"]:,}</td>'
            f'<td class="mono"><b>{c["actual_start_sample"]:,} – {c["actual_end_sample"]:,}</b></td>'
            f"<td>{_esc(clamp_txt)}</td>"
            f'<td class="mono">{c["cut_duration_s"]:.2f}s</td>'
            "</tr>"
        )
    return (
        '<div class="table-scroll" style="max-height:360px"><table class="frames">'
        "<thead><tr><th>区间</th><th>切样文件</th><th>请求取段(含留量)</th>"
        "<th>实际取段(夹取后)</th><th>首尾情况</th><th>时长</th></tr></thead>"
        f'<tbody>{"".join(rows)}</tbody></table></div>'
    )


def build_report_html(
    result: Dict[str, Any],
    out_dir: str,
    cut_manifest: Optional[Dict[str, Any]] = None,
    source_ref: str = "source.wav",
) -> str:
    css = (WEB_DIR / "styles.css").read_text(encoding="utf-8")
    segment_js = (WEB_DIR / "segment.js").read_text(encoding="utf-8")
    app_js = (WEB_DIR / "app.js").read_text(encoding="utf-8")

    meta = result["meta"]
    p = meta["parameters"]
    t = meta["tuning"]
    f = meta["frame"]

    cuts_by_id: Dict[str, str] = {}
    if cut_manifest:
        for c in cut_manifest.get("cuts", []):
            cuts_by_id[c["interval_id"]] = c["file"]

    payload = {
        "meta": meta,
        "intervals": result["intervals"],
        "trace": result["trace"],
        "cut_manifest": cut_manifest or {"cuts": []},
    }
    data_json = json.dumps(payload, ensure_ascii=True).replace("</", "<\\/")

    chips = [
        f'输入 <b>{_esc(meta["input_name"])}</b>',
        f'采样率 <b>{meta["sample_rate"]} Hz</b>',
        f'时长 <b>{meta["duration_s"]:.2f} s</b>',
        f'A4 参考 <b>{t["a4_ref_hz"]:g} Hz</b>',
        f'调音偏移 <b>{t["tune_cents"]:+.1f} cents</b>（有效 A4={t["a4_effective_hz"]:.2f}）',
        f'分析窗 <b>{f["window_ms"]:.0f} ms / 跳 {f["hop_ms"]:.1f} ms</b>（{f["n_frames"]} 帧）',
        f'最短稳定 <b>{p["min_stable_ms"]:.0f} ms</b>',
        f'候选分差 <b>{p["margin"]:.3f}</b>',
        f'证据门限 <b>{p["evidence_min"]:.2f}</b>',
        f'区间 <b>{len(result["intervals"])}</b> 个',
    ]
    chips_html = "".join(f'<span class="chip">{c}</span>' for c in chips)

    legend = "".join(
        f'<span><i style="background:{CAT_COLORS[c]}"></i>{CATEGORY_LABELS_ZH[c]}</span>'
        for c in CAT_ORDER
    )

    return f"""<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ChordLab 和弦初标报告 · {_esc(meta["input_name"])}</title>
<style>
{css}
</style>
</head>
<body>
<div class="wrap">
  <header class="report-head">
    <h1>🎹 ChordLab 离线和弦初标报告</h1>
    <div class="sub">独奏键盘 16-bit PCM 单声道 · 推断根音（转位不变）与听到的最低有效音分开标注 · 结果供排练人员核听</div>
    <div class="meta-chips">{chips_html}</div>
  </header>

  <div class="cards-summary" id="summaryCards">{_summary_py(result)}</div>

  <section class="panel">
    <h2>判定参数调整（浏览器内基于逐帧证据即时重分段）</h2>
    <div class="controls">
      <div class="control">
        <label>最短稳定时间 <output id="outMinStable">{p["min_stable_ms"]:.0f} ms</output></label>
        <input type="range" id="slMinStable" min="100" max="1500" step="10" value="{p["min_stable_ms"]:.0f}">
        <div class="hint">短于该时长的片段不视为稳定段；被同标签两侧夹住的单帧抖动会合并</div>
      </div>
      <div class="control">
        <label>候选间分差门限 margin <output id="outMargin">{p["margin"]:.3f}</output></label>
        <input type="range" id="slMargin" min="0" max="0.30" step="0.005" value="{p["margin"]}">
        <div class="hint">前两名累计证据余弦分差小于此值 → 归入「两个近似候选」</div>
      </div>
      <div class="control">
        <label>证据不足门限 <output id="outEvidence">{p["evidence_min"]:.2f}</output></label>
        <input type="range" id="slEvidence" min="0.40" max="0.90" step="0.01" value="{p["evidence_min"]}">
        <div class="hint">最佳候选分低于此值 → 归入「证据不足」</div>
      </div>
      <div class="control control-actions">
        <button class="btn" id="btnReset" type="button">恢复导出参数</button>
      </div>
    </div>
    <div class="live-note" id="liveNote">当前展示为 CLI 按导出参数生成的权威结果；拖动滑块可即时预览不同阈值下的分段与分组。</div>
  </section>

  <section class="panel timeline-wrap">
    <h2>时间轴（色块＝区间类别，黑点＝最低有效音；点击色块可试听原曲对应区段）</h2>
    <canvas id="timeline"></canvas>
    <div class="legend">{legend}<span><i style="background:#111827;border-radius:50%;width:9px;height:9px"></i>最低有效音</span></div>
  </section>

  <main id="sections">
{_sections_py(result, cuts_by_id)}
  </main>

  <details class="panel frame-details">
    <summary>逐帧原始排序与音名证据（{f["n_frames"]} 帧，可按音名/标签筛选）</summary>
    <div class="frame-filter">
      <input id="frameFilter" type="search" placeholder="筛选：音名 / 标签 / 状态，如 C、A4、Cmaj、单音、silence">
    </div>
    <div class="table-scroll">
      <table class="frames">
        <thead><tr><th>时间(s)</th><th>dBFS</th><th>状态</th><th>确认键音(MIDI名)</th><th>最低音</th><th>前三和弦候选</th></tr></thead>
        <tbody id="frameTableBody"></tbody>
      </table>
    </div>
    <div class="live-note" id="frameCount"></div>
  </details>

  <details class="panel frame-details">
    <summary>切样 WAV 清单与输入首尾实际取段（{len(cut_manifest.get("cuts", [])) if cut_manifest else 0} 段）</summary>
    {_cuts_table_py(cut_manifest)}
  </details>

  <audio id="sourceAudio" src="{_esc(source_ref)}" preload="none"></audio>

  <footer class="doc">
    <p><b>输出文件：</b><code>intervals.csv</code>（采样号区间表，Excel 可直接打开）、<code>intervals.json</code>（完整候选/提示）、
    <code>frame_trace.json</code>（逐帧证据与排序）、<code>report.html</code>（本报告）、<code>cuts/*.wav</code> 与 <code>cuts/cut_manifest.json</code>（留量切样及实际取段）。</p>
    <p><b>方法概要：</b>16-bit PCM 单声道读入 → 以 A4={t["a4_ref_hz"]:g} Hz 为参考（偏移 {t["tune_cents"]:+.1f} cents）→
    约 {f["window_ms"]:.0f} ms 重叠 Hann 窗 FFT → MIDI 基频能量 + 整数泛音否决追踪实际键音与最低有效音 →
    跨窗累计 12 音名证据 → 24 个大三/小三模板余弦评分（对转位不变）→ 分数平滑 + 多数投票 + 最短稳定时长还原连续区间 →
    按静音/单音/证据不足/近似候选分组。所有计算离线完成，无网络请求。</p>
    <p>本工具是<b>初标</b>辅助：候选与置信提示供排练人员核听确认；转位和弦的根音以和弦集合推断，低音以实际最低有效音为准，二者分列。</p>
  </footer>
</div>
<script type="module">
const DATA = {data_json};
{segment_js}
{app_js}
</script>
</body>
</html>
"""


def write_report(
    path: str,
    result: Dict[str, Any],
    cut_manifest: Optional[Dict[str, Any]] = None,
    source_ref: str = "source.wav",
) -> str:
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    html_text = build_report_html(result, os.path.dirname(os.path.abspath(path)), cut_manifest, source_ref)
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(html_text)
    return path
