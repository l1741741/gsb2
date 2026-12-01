"""把映射计划与核对结果写成 report.json / report.md。"""

from __future__ import annotations

import json
from datetime import datetime
from pathlib import Path
from typing import Any

from .timeparse import format_clock


def write_report_json(path: str | Path, payload: dict[str, Any]) -> Path:
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    return p


def _md_escape(text: Any) -> str:
    return str(text if text is not None else "").replace("\\", "\\\\").replace("|", "\\|").replace("\n", " ")


def _f3(v: Any) -> str:
    if v is None or v == "":
        return "—"
    try:
        return f"{float(v):.3f}"
    except (TypeError, ValueError):
        return str(v)


def render_report_md(plan: dict[str, Any], *, verification: dict[str, Any] | None = None,
                     copy_error: str | None = None, command: str = "") -> str:
    v = plan["video"]
    c = plan["counts"]
    lines: list[str] = []
    lines.append("# 演出章节转换报告")
    lines.append("")
    lines.append(f"- 生成时间：{datetime.now().strftime('%Y-%m-%d %H:%M:%S')}")
    lines.append(f"- 工具：chaptertool {plan.get('version', '?')}（Python + 本机 ffmpeg/ffprobe，离线）")
    lines.append(f"- 成片：`{v['path']}`")
    lines.append(f"- 画面：{v['width']}×{v['height']}，编码 {v['codec_name']}，"
                 f"探测到 **{v['frame_count']}** 个呈现帧；"
                 f"平均帧率标称 {v['avg_frame_rate']}（仅参考，落点不使用恒定帧率假设）")
    lines.append(f"- 时间坐标：{plan['coordinate_label']}；"
                 f"第一可见帧原始 PTS={v['base_pts']:.6f}s，末帧结束估计="
                 f"{v['last_frame_end_rel']:.6f}s，相邻帧间隔中位数={v['median_interval_sec'] * 1000:.2f}ms")
    if command:
        lines.append(f"- 运行命令：`{command}`")
    lines.append("")

    status = "✅ 转换成功" if not plan["blocked"] else "⛔ 校验未通过（存在错误级问题，未导出章节/副本）"
    lines.append(f"## 结论：{status}")
    lines.append("")
    lines.append(f"输入章节 {c['chapters_input']} 条；剪段 {c['segments_input']} 段"
                 f"（其中源段 {c['source_segments']}、无来源过场 {c['transition_segments']}）；"
                 f"逐段映射记录 {c['mapping_pieces']} 条；导出 ffmpeg 章节 **{c['export_chapters']}** 条"
                 f"（同帧合并 {c['same_frame_merges']} 组、重放组 {c['replay_groups']} 个）。")
    lines.append(f"报告问题分类计数：错误 {c['errors']} / 警告 {c['warnings']} / 提示 {c['infos']}。")
    lines.append("")

    # ---- 异常分类（题面要求区分的三类） -----------------------------------
    lines.append("## 1. 异常与分类")
    lines.append("")
    lines.append("### 1.1 两个剪段争用同一成片区间（`output_interval_overlap`，错误）")
    overlaps = [f for f in plan["findings"] if f["code"] == "output_interval_overlap"]
    if overlaps:
        lines.append("| 剪段 A | 剪段 B | 争用区间(s) | 重叠时长(s) |")
        lines.append("|---|---|---|---|")
        for f in overlaps:
            d = f["details"]
            lines.append(f"| `{d['a']}` | `{d['b']}` | "
                         f"[{_f3(d['overlap_start'])}, {_f3(d['overlap_end'])}) | "
                         f"{_f3(d['overlap_seconds'])} |")
    else:
        lines.append("无。所有剪段的成片区间两两不重叠（端点相接的硬切不算争用）。")
    lines.append("")

    lines.append("### 1.2 完全被剪掉的章节（`chapter_cut_away`，警告）")
    cuts = [f for f in plan["findings"] if f["code"] == "chapter_cut_away"]
    if cuts:
        lines.append("| 章节 ID | 标题 | 节目时钟区间(s) |")
        lines.append("|---|---|---|")
        for f in cuts:
            d = f["details"]
            r = d["program_range"]
            lines.append(f"| `{d['chapter_id']}` | {_md_escape(d['title'])} | "
                         f"[{_f3(r[0])}, {_f3(r[1])}) |")
    else:
        lines.append("无。")
    lines.append("")

    lines.append("### 1.3 无来源的过场（`sourceless_transition`，提示）")
    trans = [f for f in plan["findings"] if f["code"] == "sourceless_transition"]
    if trans:
        lines.append("| 剪段 | 标签 | 成片区间(s) | 首帧帧号 | 首帧时间(s) |")
        lines.append("|---|---|---|---|---|")
        for f in trans:
            d = f["details"]
            r = d["out_range"]
            lines.append(f"| `{d['segment_id']}` | {_md_escape(d['label'])} | "
                         f"[{_f3(r[0])}, {_f3(r[1])}) | {d['first_frame_index']} | "
                         f"{d['first_frame_time']:.6f} |")
    else:
        lines.append("无。")
    lines.append("")

    lines.append("### 1.4 重放区间（`replay_interval`：同一源区间多次出现，各自独立跳转）")
    if plan["replay_groups"]:
        for rg in plan["replay_groups"]:
            occ = "；".join(f"第{m['occurrence']}次 `{m['segment_id']}`@成片[{_f3(m['out_start'])},{_f3(m['out_end'])})"
                            for m in rg["occurrences"])
            lines.append(f"- 重放组 `{rg['replay_group']}`：源区间 "
                         f"[{_f3(rg['src_start'])}, {_f3(rg['src_end'])}) → {occ}")
    else:
        lines.append("无。")
    lines.append("")

    lines.append("### 1.5 其他边界与提示")
    other_codes = {"nonzero_start", "same_frame_titles", "boundary_clamped",
                   "uncovered_final_range", "chapter_partially_cut", "segment_beyond_video",
                   "source_range_overlap", "table_parse_error", "chapter_invalid", "segment_invalid"}
    others = [f for f in plan["findings"] if f["code"] in other_codes]
    if others:
        for f in others:
            lines.append(f"- **[{f['severity']}·{f['code']}]** {_md_escape(f['message'])}")
    else:
        lines.append("无。")
    lines.append("")

    # ---- 导出章节 ----------------------------------------------------------
    lines.append("## 2. 导出的 ffmpeg 章节（已吸附到真实帧）")
    lines.append("")
    lines.append("| # | 章节标题 | 起点(s) | 终点(s) | 交付片帧号 | 原始PTS(s) | 合并标题 | 来源记录 |")
    lines.append("|---|---|---|---|---|---|---|---|")
    for ec in plan["export_chapters"]:
        src_refs = ", ".join(
            (e.get("chapter_id") or e.get("segment_id") or e["source_ref"])
            for e in ec["entries"]
        )
        raw_pts = v["frames"][ec["frame_index"]]["pts_raw"] if ec["frame_index"] < len(v["frames"]) else ""
        lines.append(
            f"| {ec['export_index'] + 1} | {_md_escape(ec['title'])} | "
            f"{ec['start_time_sec']:.6f} | {ec['end_time_sec']:.6f} | "
            f"{ec['frame_index']} | {raw_pts:.6f} | {'是' if ec['merged'] else '否'} | "
            f"{_md_escape(src_refs)} |"
        )
    lines.append("")
    lines.append("> 章节文件为 `chapters.ffmeta`（`TIMEBASE=1/1000000`），"
                 "可用 `ffmpeg -i 成片.mp4 -i chapters.ffmeta -map 0 -map_chapters 1 -c copy 副本.mp4` 写入容器。")
    lines.append("")

    # ---- 逐段映射摘要 ------------------------------------------------------
    lines.append("## 3. 逐段映射对照（完整字段见 `mapping_table.csv`）")
    lines.append("")
    lines.append("| 章节 | 剪段 | 重放 | 源重叠区间(s) | 映射成片起点(s) | 吸附帧号 | 落帧差(s) |")
    lines.append("|---|---|---|---|---|---|---|")
    for p in plan["pieces"]:
        rg = f"{p['replay_group']}#{p['replay_occurrence']}" if p["replay_group"] else "—"
        lines.append(
            f"| {_md_escape(p['chapter_id'])}《{_md_escape(p['chapter_title'])}》"
            f"({p['piece_index']}/{p['piece_count']}) | `{p['segment_id']}` | {rg} | "
            f"[{_f3(p['overlap_src_range'][0])}, {_f3(p['overlap_src_range'][1])}) | "
            f"{p['map_target_start']:.6f} | {p['snap_start_frame']} | "
            f"{p['snap_start_delta_sec']:+.6f} |"
        )
    lines.append("")

    # ---- 定位具体帧 --------------------------------------------------------
    lines.append("## 4. 从报告定位交付片的具体一帧")
    lines.append("")
    lines.append("帧号是 ffprobe `-show_frames` 按呈现时间排序后的 0 基序号；"
                 "样片全部以 `-bf 0` 编码，帧号与 ffmpeg `select=eq(n,K)` 一致。"
                 "可用下面任一命令把该帧导出为 PNG 核对画面（画面内烧录了全局帧号与时间）：")
    lines.append("")
    lines.append("```sh")
    lines.append(f'ffmpeg -y -i "{v["path"]}" -vf "select=eq(n,<帧号>)" -vframes 1 locate_frame.png')
    lines.append("# 或按时间定位（对含 B 帧的文件更稳妥）：")
    lines.append(f'ffmpeg -y -ss <起点秒> -i "{v["path"]}" -frames:v 1 locate_frame.png')
    lines.append("```")
    lines.append("")
    lines.append("关键锚点：")
    for ec in plan["export_chapters"]:
        first = ec["entries"][0]
        label = ec["title"]
        lines.append(f"- 第 {ec['export_index'] + 1} 章《{_md_escape(label)}》→ "
                     f"**帧 {ec['frame_index']}**，时间 {ec['start_time_sec']:.6f}s，"
                     f"来源 `{first['source_ref']}`；"
                     f"提取：`ffmpeg -y -i \"{v['path']}\" -vf \"select=eq(n\\,{ec['frame_index']})\" "
                     f"-vframes 1 locate_{ec['export_index'] + 1:02d}.png`")
    lines.append("")

    # ---- 副本核对 ----------------------------------------------------------
    lines.append("## 5. 容器元数据副本与读回核对")
    if copy_error:
        lines.append(f"❌ 副本生成/核对失败：{_md_escape(copy_error)}")
        lines.append("暂存副本已清理，目标路径不会留下貌似成功的文件，原片未被修改。")
    elif verification is None:
        lines.append("本次运行未要求生成副本（未传 `--copy`）。需要时加 `--copy 输出.mp4`，"
                     "工具会自动生成、读回核对并原子发布。")
    else:
        lines.append(f"核对结果：{'✅ 通过' if verification.get('ok') else '❌ 未通过'}")
        if verification.get("dest"):
            lines.append(f"- 副本路径：`{verification['dest']}`"
                         + (f"（sha256 `{verification.get('dest_sha256', '')[:16]}…`）"
                            if verification.get("dest_sha256") else ""))
        chk = (verification.get("checks") or {}).get("chapters", {})
        lines.append(f"- 章节读回：期望 {chk.get('expected_count')} 条 / 读回 {chk.get('readback_count')} 条；"
                     f"标题逐字一致：{chk.get('all_titles_exact')}；全部正长度：{chk.get('all_positive')}")
        landing = chk.get("frame_landing", [])
        if landing:
            worst = max(abs(x["landing_delta_sec"]) for x in landing)
            lines.append(f"- 章节起点对真实帧的最大偏差：{worst * 1000:.3f} ms（容差 5 ms）")
        streams = (verification.get("checks") or {}).get("streams", {})
        lines.append(f"- 原始流参数与包大小序列全部一致：{streams.get('all_original_streams_preserved')}；"
                     f"副本新增流：{[s.get('codec_type') + ':' + str(s.get('codec_name')) for s in streams.get('added_streams', [])]}")
        dec = (verification.get("checks") or {}).get("decode", {})
        if dec.get("ran"):
            lines.append(f"- 全片解码检查（`ffmpeg -xerror -f null -`）：{'通过' if dec.get('ok') else '有错误输出'}")
        if not verification.get("ok"):
            lines.append("")
            lines.append("失败明细：")
            for e in verification.get("errors", []):
                lines.append(f"  - {_md_escape(e)}")
    lines.append("")
    return "\n".join(lines)


def write_reports(
    outdir: str | Path,
    plan: dict[str, Any],
    *,
    verification: dict[str, Any] | None = None,
    copy_error: str | None = None,
    command: str = "",
    extra_meta: dict[str, Any] | None = None,
) -> tuple[Path, Path]:
    out = Path(outdir)
    out.mkdir(parents=True, exist_ok=True)
    payload = {
        "generated_at": datetime.now().isoformat(timespec="seconds"),
        "command": command,
        "plan": plan,
        "verification": verification,
        "copy_error": copy_error,
        **(extra_meta or {}),
    }
    json_path = write_report_json(out / "report.json", payload)
    md_path = out / "report.md"
    md_path.write_text(
        render_report_md(plan, verification=verification, copy_error=copy_error, command=command),
        encoding="utf-8",
    )
    return json_path, md_path
