"""交付报告与逐段来源表输出。

产物:
* ``report/source_table.csv`` / ``source_table.json`` —— 每个
  (片段 × 输出轨) 一行的来源追溯表(选了哪个文件的哪条流、语言标签、
  母版 default 标记、偏移参数、槽位样本数、补静音等);
* ``markers/track_markers.json`` —— 输出轨标记 + 全片切点(样本/秒),
  供下游或自检核对;
* ``report/report.md`` —— 人读交付检查报告(含读回验证结论)。
"""

from __future__ import annotations

import csv
import json
from datetime import datetime
from pathlib import Path
from typing import Any, Iterable

from . import __version__


CSV_COLUMNS: list[str] = [
    "project",
    "segment_index",
    "segment_id",
    "slot_start_sec",
    "slot_end_sec",
    "slot_samples",
    "output_track_id",
    "output_language",
    "purpose",
    "is_default",
    "resolution_status",
    "selection_mode",
    "source_file",
    "source_stream_index",
    "source_audio_ordinal",
    "source_language_tag",
    "source_title",
    "source_default_disposition",
    "source_sample_rate",
    "source_channels",
    "source_duration_sec",
    "source_start_time_sec",
    "source_trim_sec",
    "slot_offset_sec",
    "chunk_samples",
    "chunk_actual_samples",
    "notes",
]


def write_json(path: str | Path, obj: Any) -> Path:
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(obj, ensure_ascii=False, indent=2, allow_nan=False), encoding="utf-8")
    return p


def write_source_csv(path: str | Path, rows: list[dict[str, Any]]) -> Path:
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    with p.open("w", encoding="utf-8-sig", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=CSV_COLUMNS, extrasaction="ignore")
        writer.writeheader()
        for row in rows:
            flat = dict(row)
            flat["notes"] = " | ".join(row.get("notes", []) or [])
            writer.writerow(flat)
    return p


def write_source_json(path: str | Path, rows: list[dict[str, Any]]) -> Path:
    return write_json(path, {"schema": "audio-delivery-source-table/1", "rows": rows})


def _fmt(v: Any, digits: int = 3) -> str:
    if v is None:
        return ""
    if isinstance(v, float):
        return f"{v:.{digits}f}"
    return str(v)


def _md_table(headers: list[str], rows: Iterable[list[Any]]) -> str:
    lines = ["| " + " | ".join(headers) + " |",
             "| " + " | ".join(["---"] * len(headers)) + " |"]
    for row in rows:
        cells = []
        for c in row:
            s = _fmt(c) if not isinstance(c, str) else c
            s = s.replace("|", "\\|").replace("\n", " ")
            cells.append(s)
        lines.append("| " + " | ".join(cells) + " |")
    return "\n".join(lines)


def render_report_md(ctx: dict[str, Any]) -> str:
    """根据构建上下文渲染 Markdown 报告。

    ctx 键: project, generated_at, status(PASS/FAIL/BLOCKED), manifest_path,
    video_out, audio_masters(list), markers_path, source_csv, source_json,
    total_sec, total_samples, sample_rate, channels, fps, cuts(list),
    tracks(list[dict]), segments(list[dict] 含 resolutions/slot),
    issues(list), verification(dict|None), tone(dict|None), extra_notes(list)。
    """
    L: list[str] = []
    sec_no = 0

    def h(title: str) -> str:
        nonlocal sec_no
        sec_no += 1
        return f"## {sec_no}. {title}"

    L.append(f"# 多音轨教学视频交付检查报告 — {ctx['project']}")
    L.append("")
    L.append(f"- 生成时间: {ctx.get('generated_at')}")
    L.append(f"- 工具版本: audio_delivery {__version__}(Python 标准库 + 本机 ffmpeg)")
    L.append(f"- 清单: `{ctx.get('manifest_path')}`")
    status = ctx.get("status", "UNKNOWN")
    badge = {"PASS": "✅ PASS", "FAIL": "❌ FAIL", "BLOCKED": "⛔ BLOCKED"}.get(status, status)
    L.append(f"- 结论: **{badge}**")
    if ctx.get("video_out"):
        L.append(f"- 交付视频: `{ctx['video_out']}`")
    if ctx.get("audio_masters"):
        L.append("- 无损拼接主轨(PCM WAV, 样本精确):")
        for a in ctx["audio_masters"]:
            L.append(f"  - `{a}`")
    if ctx.get("markers_path"):
        L.append(f"- 音轨标记/切点: `{ctx['markers_path']}`")
    L.append(f"- 逐段来源表: `{ctx.get('source_csv')}` / `{ctx.get('source_json')}`")
    L.append("")

    # 时间线与切点
    L.append(h("统一时间线与切点"))
    L.append("")
    L.append(
        f"目标音频格式: {ctx.get('sample_rate')} Hz / {ctx.get('channels')} 声道 / s16 PCM; "
        f"视频统一帧率 {ctx.get('fps')} fps。每段占据固定槽位, 槽位样本数按归一化后"
        f"视频帧数对齐(每帧 {ctx.get('sample_rate') // max(1, ctx.get('fps', 1))} 个音频样本); "
        f"逐段 WAV 以整数样本拼接, 切点为累计样本数, 不存在累计漂移。"
    )
    L.append("")
    cuts = ctx.get("cuts", [])
    if cuts:
        L.append(_md_table(
            ["#", "片段", "槽起点(s)", "槽终点(s)", "槽样本数", "累计起点样本"],
            [[c["index"] + 1, c["segment_id"], _fmt(c["start_sec"]), _fmt(c["end_sec"]),
              c["samples"], c["start_sample"]] for c in cuts],
        ))
        L.append("")
        L.append(f"全片总长: **{_fmt(ctx.get('total_sec'))} s** "
                 f"({ctx.get('total_samples')} 样本 @ {ctx.get('sample_rate')} Hz)。")
        L.append("")

    # 输出轨
    L.append(h("输出音轨与默认轨"))
    L.append("")
    tracks = ctx.get("tracks", [])
    if tracks:
        L.append(_md_table(
            ["输出序", "轨 id", "语言(键/写入标签)", "用途", "标题标记", "默认轨"],
            [[k, t["id"], f"{t['lang_key']} / {t['lang_tag']}", t["purpose"],
              t["title"], "★ 是" if t["default"] else "否"] for k, t in enumerate(tracks)],
        ))
        L.append("")
        L.append("选择依据为清单指定的语言+用途与显式 pick; **母版自身的 default 轨标记"
                 "仅作审计记录, 不参与选轨**。")
        L.append("")

    # 逐段来源
    L.append(h("逐段来源归并"))
    L.append("")
    for seg in ctx.get("segments", []):
        slot = seg.get("slot") or {}
        L.append(f"### 片段 {seg['index'] + 1}. `{seg['id']}` — `{seg['file']}`")
        L.append("")
        L.append(f"槽位: {_fmt(slot.get('start_sec'))} ~ {_fmt(slot.get('end_sec'))} s "
                 f"({slot.get('samples')} 样本); 清单时长覆盖: "
                 f"{seg.get('duration_override') if seg.get('duration_override') is not None else '无(取母版)'}")
        L.append("")
        rows = []
        for r in seg.get("resolutions", []):
            src = (f"流 #{r['stream_index']}(音频序 {r['audio_ordinal']}) "
                   f"lang={r['source_language'] or '无标签'} "
                   f"title={r['source_title'] or '—'}") if r["stream_index"] is not None else "—"
            offset = []
            if r.get("source_trim"):
                offset.append(f"trim_head={r['source_trim']}s")
            if r.get("slot_offset"):
                offset.append(f"slot_offset={r['slot_offset']}s")
            chunk = seg.get("chunks", {}).get(r["track_id"], {})
            rows.append([
                r["track_id"], r["status"], r["mode"], src,
                "母版 default" if r.get("source_is_default") else "",
                ", ".join(offset) or "—",
                chunk.get("actual_samples") if chunk else "",
                "; ".join(r.get("notes", [])),
            ])
        L.append(_md_table(
            ["输出轨", "状态", "选择方式", "来源流", "母版默认", "偏移处理", "块样本", "说明"],
            rows,
        ))
        L.append("")

    # 问题
    issues = ctx.get("issues", [])
    if issues:
        L.append(h("裁决问题与处理"))
        L.append("")
        errs = [i for i in issues if i.get("severity", "error") == "error"]
        warns = [i for i in issues if i.get("severity", "error") != "error"]
        if errs:
            L.append("### 阻断问题")
            L.append("")
            for i in errs:
                L.append(f"- **[{i.get('code')}]** `{i.get('segment', '-')}` / "
                         f"`{i.get('track', '-')}`: {i.get('message')}")
            L.append("")
        if warns:
            L.append("### 警告 / 需知悉")
            L.append("")
            for i in warns:
                L.append(f"- **[{i.get('code')}]** `{i.get('segment', '-')}` / "
                         f"`{i.get('track', '-')}`: {i.get('message')}")
            L.append("")
        missing = [i for i in issues if i.get("code") == "missing_track"]
        fills = [r for s in ctx.get("segments", []) for r in s.get("resolutions", [])
                 if r.get("mode") == "missing_silence"]
        if fills:
            L.append("**缺轨补静音明细(未借用任何其他语言):**")
            for r in fills:
                L.append(f"- 片段 `{r['segment_id']}` 的输出轨 `{r['track_id']}` "
                         f"按清单策略补 {ctx.get('sample_rate')}Hz 等长静音块。")
            L.append("")

    # 读回验证
    ver = ctx.get("verification")
    if ver:
        L.append(h("读回验证(ffprobe 重新打开交付 MP4)"))
        L.append("")
        L.append(f"验证文件: `{ver.get('video')}`")
        L.append("")
        L.append(_md_table(
            ["检查项", "结果", "详情"],
            [[c["name"], "✅" if c["ok"] else "❌", c["detail"]] for c in ver.get("checks", [])],
        ))
        L.append("")

    # 标识音自检
    tone = ctx.get("tone")
    if tone:
        L.append(h("标识音时间线核对(自生成 ID tone)"))
        L.append("")
        L.append(f"分析对象: `{tone.get('wav')}`; 时间容差 ±{tone.get('time_tol')}s; "
                 f"总体: **{'全部通过' if tone.get('all_ok') else '存在不符'}**")
        L.append("")
        L.append(_md_table(
            ["事件", "期望频率Hz", "期望起播s", "实测起播s", "漂移ms", "实测频率", "结果"],
            [[m["id"], m["freq"], m["expected"],
              m.get("detected_onset") if m.get("detected_onset") is not None else "—",
              "" if m.get("drift") is None else round(m["drift"] * 1000, 1),
              m.get("detected_freq") if m.get("detected_freq") is not None else "—",
              "✅" if m["ok"] else f"❌ {m['reason']}"] for m in tone.get("matches", [])],
        ))
        if tone.get("unmatched_bursts"):
            L.append("")
            L.append("未匹配的额外音 burst(应为空; 出现说明有切尾残留/错轨):")
            for b in tone["unmatched_bursts"]:
                L.append(f"- onset={b['onset']}s freq={b['freq']}")
        L.append("")

    if ctx.get("extra_notes"):
        L.append(h("备注"))
        L.append("")
        for n in ctx["extra_notes"]:
            L.append(f"- {n}")
        L.append("")

    return "\n".join(L)


def write_report_md(path: str | Path, ctx: dict[str, Any]) -> Path:
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(render_report_md(ctx), encoding="utf-8")
    return p


def now_iso() -> str:
    return datetime.now().replace(microsecond=0).isoformat(timespec="seconds")
