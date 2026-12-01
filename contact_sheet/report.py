"""导出映射明细 (JSON/CSV)、重复帧清单与中文报告 report.md。"""

from __future__ import annotations

import csv
import json
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

from . import __version__, SCHEMA
from .mapping import SlotMapping, duplicate_groups, tail_events
from .ffprobe import FrameTable, VideoInfo

CSV_COLUMNS = [
    ("slot", "格子序号"),
    ("out_time", "输出时刻(秒)"),
    ("sample_id", "采样点ID"),
    ("note", "备注"),
    ("segment_id", "曲线段"),
    ("kind", "段类型"),
    ("speed", "速度(源秒/输出秒)"),
    ("requested_src_time", "曲线请求源时间(秒)"),
    ("status", "状态"),
    ("missing_reason", "缺失原因"),
    ("frame_index", "真实帧序号"),
    ("frame_pts", "帧PTS(秒)"),
    ("boundary_start", "画面边界起(秒)"),
    ("boundary_end", "画面边界止(秒)"),
    ("snap_delta", "贴边修正(秒)"),
    ("near_boundary", "是否贴边界"),
    ("tail_zone", "是否片尾窗口"),
    ("peer_slots", "同帧其它格子"),
    ("frame_file", "唯一帧文件"),
    ("slot_file", "单帧文件"),
]

REASON_CN = {
    "no_curve_coverage": "输出时刻不在任何速度曲线段内 (时间断点/空隙)",
    "before_source_start": "映射源时间早于源片首帧",
    "after_source_end": "映射源时间晚于源片片尾边界",
    "source_has_no_frames": "源片没有可枚举的视频帧",
    "extraction_failed": "ffmpeg 抽帧失败",
}


def write_mapping_csv(path: Path, slots: List[SlotMapping]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8-sig", newline="") as f:
        writer = csv.writer(f)
        writer.writerow([cn for _, cn in CSV_COLUMNS])
        for sm in slots:
            row = {
                "slot": sm.slot,
                "out_time": f"{sm.out_time:.6f}",
                "sample_id": sm.sid or "",
                "note": sm.note or "",
                "segment_id": sm.segment_id or "",
                "kind": sm.kind or "",
                "speed": "" if sm.speed is None else f"{sm.speed:.6f}",
                "requested_src_time": "" if sm.requested_src_time is None
                else f"{sm.requested_src_time:.6f}",
                "status": sm.status,
                "missing_reason": sm.missing_reason or "",
                "frame_index": "" if sm.frame_index is None else sm.frame_index,
                "frame_pts": "" if sm.frame_pts is None else f"{sm.frame_pts:.6f}",
                "boundary_start": "" if sm.boundary_start is None else f"{sm.boundary_start:.6f}",
                "boundary_end": "" if sm.boundary_end is None else f"{sm.boundary_end:.6f}",
                "snap_delta": "" if sm.snap_delta is None else f"{sm.snap_delta:.6f}",
                "near_boundary": int(sm.near_boundary),
                "tail_zone": int(sm.tail_zone),
                "peer_slots": ";".join(f"{n:03d}" for n in sm.peer_slots),
                "frame_file": sm.frame_file or "",
                "slot_file": sm.slot_file or "",
            }
            writer.writerow([row[key] for key, _ in CSV_COLUMNS])


def write_duplicates_csv(path: Path, slots: List[SlotMapping]) -> None:
    groups = duplicate_groups(slots)
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8-sig", newline="") as f:
        w = csv.writer(f)
        w.writerow(["frame_index", "frame_pts", "boundary_start", "boundary_end",
                    "slot", "out_time", "segment_id", "speed", "occurrence_index_in_group"])
        for g in groups:
            members = [s for s in slots if s.frame_index == g["frame_index"]]
            for occ, sm in enumerate(members, start=1):
                w.writerow([g["frame_index"], f"{g['frame_pts']:.6f}",
                            f"{g['boundary'][0]:.6f}", f"{g['boundary'][1]:.6f}",
                            f"#{sm.slot:03d}", f"{sm.out_time:.6f}",
                            sm.segment_id or "",
                            "" if sm.speed is None else f"{sm.speed:.6f}", occ])


def build_mapping_json(plan, slots: List[SlotMapping], info: VideoInfo,
                       curve_diag: Dict[str, Any], sheets: List[Path],
                       out_dir: Path, command: List[str]) -> Dict[str, Any]:
    groups = duplicate_groups(slots)
    tails = tail_events(slots, FrameTable(info))
    ok = sum(1 for s in slots if s.status == "ok")
    missing = len(slots) - ok
    return {
        "tool": "contact_sheet",
        "version": __version__,
        "schema": SCHEMA,
        "generated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "command": command,
        "plan_title": plan.raw.get("title"),
        "source": {
            "path": info.path,
            "summary": info.to_summary(),
            "frame_table": [
                {"index": f.index, "pts": round(f.pts, 9),
                 "duration": f.duration, "key_frame": f.key_frame,
                 "pict_type": f.pict_type}
                for f in info.frames
            ],
        },
        "counts": {
            "slots": len(slots),
            "ok": ok,
            "missing": missing,
            "unique_source_frames": len({s.frame_index for s in slots
                                         if s.status == "ok"}),
            "duplicate_groups": len(groups),
            "duplicate_occurrences": sum(g["count"] for g in groups),
        },
        "slots": [s.to_dict() for s in slots],
        "duplicate_groups": groups,
        "diagnostics": {
            "curve": curve_diag,
            "tail_events": tails,
            "source_pts_deltas": FrameTable(info).pts_deltas(),
        },
        "outputs": {
            "sheets": [str(p.relative_to(out_dir)) if p.is_relative_to(out_dir) else str(p)
                       for p in sheets],
            "mapping_csv": "mapping.csv",
            "duplicates_csv": "duplicates.csv",
            "report_md": "report.md",
            "frames_dir": "frames/",
            "by_source_dir": "by_source/",
            "verification_dir": "verification/",
        },
    }


def write_mapping_json(path: Path, payload: Dict[str, Any]) -> None:
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")


def _fmt(v: Optional[float], digits: int = 3) -> str:
    return "-" if v is None else f"{v:.{digits}f}"


def write_report_md(path: Path, plan, slots: List[SlotMapping], info: VideoInfo,
                    curve_diag: Dict[str, Any], sheets: List[Path],
                    out_dir: Path) -> None:
    groups = duplicate_groups(slots)
    tails = tail_events(slots, FrameTable(info))
    ok = [s for s in slots if s.status == "ok"]
    missing = [s for s in slots if s.status != "ok"]
    counts = {
        "slots": len(slots), "ok": len(ok), "missing": len(missing),
        "unique": len({s.frame_index for s in ok}),
        "dup_groups": len(groups),
    }
    L: List[str] = []
    L.append("# 时间接触表生成报告")
    L.append("")
    L.append(f"- 生成时间 (UTC): {datetime.now(timezone.utc).strftime('%Y-%m-%d %H:%M:%S')}")
    L.append(f"- 工具: contact_sheet {__version__} (Python 标准库 + 本机 ffmpeg)")
    L.append(f"- 计划: `{plan.plan_path or '(内联计划)'}`")
    if plan.raw.get("title"):
        L.append(f"- 计划标题: {plan.raw['title']}")
    L.append(f"- 源片: `{info.path}`")
    L.append(f"- 源片规格: {info.width}x{info.height}, {info.codec}, "
             f"标称帧率 r={_fmt(info.r_frame_rate)} / ffprobe平均 {_fmt(info.avg_frame_rate)} fps, "
             f"按帧PTS推算平均 {_fmt(info.computed_avg_fps)} fps, "
             f"声明时长 {_fmt(info.duration)}s, 枚举帧数 {info.frame_count}")
    L.append(f"- 采样格子: {counts['slots']} 个; 成功落帧 {counts['ok']}; "
             f"缺失 {counts['missing']}; 命中唯一源帧 {counts['unique']} 个; "
             f"重复帧组 {counts['dup_groups']} 组")
    L.append("")
    L.append("## 1. 输出时刻 -> 源时间 -> 真实画面边界")
    L.append("")
    L.append("所有时间单位为秒, 源时间时钟与 ffprobe 的 `pts_time` 一致; "
             "帧 i 的真实呈现边界为 `[帧PTS_i, 下一帧PTS)` (末帧到片尾边界)。")
    L.append("查不到的时刻状态为 `missing`, 不抽取、不使用相邻帧, 接触表中为红色占位格。")
    L.append("")
    L.append("| # | 输出时刻 | 曲线段 | 速度 | 曲线请求源时间 | 状态 | 真实帧 | 帧PTS | 画面边界 | 备注 |")
    L.append("|---:|---:|---|---:|---:|---|---:|---:|---|---|")
    for sm in slots:
        if sm.status == "ok":
            boundary = f"[{_fmt(sm.boundary_start)},{_fmt(sm.boundary_end)})"
            frame = f"F{sm.frame_index:05d}"
            status = "OK"
            note = "贴边" if sm.near_boundary else ("片尾窗口" if sm.tail_zone else "")
            if sm.peer_slots:
                note = f"重复: 同帧格子 " + ",".join(f"#{n:03d}" for n in sm.peer_slots)
        else:
            boundary = "-"
            frame = "-"
            status = "缺失"
            note = REASON_CN.get(sm.missing_reason or "", sm.missing_reason or "")
        L.append("| {slot:03d} | {ot:.3f} | {seg} | {spd} | {src} | {st} | {fr} | {pts} | {bd} | {nt} |".format(
            slot=sm.slot, ot=sm.out_time, seg=sm.segment_id or "-",
            spd=_fmt(sm.speed, 2) if sm.speed is not None else "-",
            src=_fmt(sm.requested_src_time), st=status, fr=frame,
            pts=_fmt(sm.frame_pts), bd=boundary, nt=note))
    L.append("")

    L.append("## 2. 同一源帧在不同输出时刻的出现位置")
    L.append("")
    if not groups:
        L.append("本次没有源帧被多个输出时刻复用。")
    else:
        L.append("接触表主图中这些格子带琥珀色边框并互相标注格子号; "
                 "另有 `duplicates_sheet.png` 与 `duplicates.csv` 汇总。")
        L.append("")
        for g in groups:
            L.append(f"- **F{g['frame_index']:05d}** (PTS {g['frame_pts']:.3f}s, "
                     f"边界 [{g['boundary'][0]:.3f},{g['boundary'][1]:.3f})) 出现 "
                     f"{g['count']} 次:")
            for slot_no, out_t, seg in zip(g["slots"], g["out_times"], g["segments"]):
                L.append(f"  - 格子 `#{slot_no:03d}`: 输出时刻 {out_t:.3f}s, 曲线段 `{seg or '-'}`"
                         + (" (停格)" if seg and any(
                             fs["segment_id"] == seg for fs in curve_diag.get("freeze_segments", []))
                            else ""))
    L.append("")

    L.append("## 3. 片尾与越界事件")
    L.append("")
    tail_end = FrameTable(info).tail_end()
    L.append(f"源片首帧 PTS = {info.frames[0].pts:.6f}s; 末帧 F{info.frame_count - 1:05d} "
             f"PTS = {info.frames[-1].pts:.6f}s; 推算片尾边界 = {tail_end:.6f}s。")
    L.append("")
    if not tails:
        L.append("没有片尾/越界事件。")
    else:
        for ev in tails:
            L.append(f"- [{ev['kind']}] {ev['message']}")
    L.append("")
    if missing:
        L.append("### 缺失时刻清单 (未取邻帧)")
        L.append("")
        for sm in missing:
            L.append(f"- 格子 `#{sm.slot:03d}` 输出 {sm.out_time:.3f}s: "
                     f"{REASON_CN.get(sm.missing_reason or '', sm.missing_reason or '')}"
                     + (f" (请求源时间 {sm.requested_src_time:.3f}s)"
                        if sm.requested_src_time is not None else ""))
        L.append("")

    L.append("## 4. 时间断点 (曲线空隙 / 映射跳变 / 源片 PTS 间隔异常)")
    L.append("")
    bps = curve_diag.get("breakpoints", [])
    if not bps:
        L.append("- 分段之间首尾连续, 未发现输出时间断点或源时间跳变。")
    else:
        for bp in bps:
            L.append(f"- [{bp['type']}] {bp['message']}")
    # 源片 PTS 间隔异常 (相对中位数显著偏大)
    deltas = FrameTable(info).pts_deltas()
    if deltas:
        ds = sorted(d["delta"] for d in deltas)
        median = ds[len(ds) // 2]
        big = [d for d in deltas if median > 0 and d["delta"] > 1.8 * median]
        if big:
            L.append("")
            L.append(f"源片相邻帧间隔中位数 {median * 1000:.1f}ms; 以下间隔明显变化 "
                     f"(VFR 变速或时间戳断点, 落帧以实际 PTS 区间为准):")
            for d in big[:20]:
                ratio = d["delta"] / median if median else 0
                L.append(f"  - F{d['after_frame']:05d} -> F{d['after_frame'] + 1:05d}: "
                         f"{d['delta'] * 1000:.1f}ms (中位数的 {ratio:.2f}x)")
            if len(big) > 20:
                L.append(f"  - 其余 {len(big) - 20} 处见 mapping.json 的 source_pts_deltas")
    L.append("")

    L.append("## 5. 退化曲线")
    L.append("")
    deg = curve_diag.get("degenerate_segments", [])
    freezes = curve_diag.get("freeze_segments", [])
    if not deg and not freezes:
        L.append("未发现退化曲线; 也没有显式停格段。")
    if freezes:
        L.append("显式停格段 (合法的停格效果, 多格命中同一源帧):")
        for fs in freezes:
            L.append(f"- 段 `{fs['segment_id']}`: 输出 {fs['start']:.3f}..{fs['end']:.3f}s, "
                     f"保持源时间 {fs['source_time']:.3f}s")
    if deg:
        L.append("")
        L.append("检测到的退化/异常段 (仍按其语义求值并在明细中体现):")
        for d in deg:
            L.append(f"- 段 `{d['segment_id']}` [{d['code']}]: {d['message']}")
    dc = curve_diag.get("direction_changes", [])
    if dc:
        L.append("")
        L.append("方向变化 (正放/倒放切换, 用于核对倒放取帧):")
        for d in dc:
            L.append(f"- {d['message']}")
    L.append("")

    L.append("## 6. 产物清单")
    L.append("")
    L.append("- 接触表: " + ", ".join(f"`{p.name}`" for p in sheets))
    if groups:
        L.append("- 重复帧汇总图: `duplicates_sheet.png`")
    L.append("- 单帧: `frames/slot_XXXX.png` (每个输出格子一张, 同帧内容相同)")
    L.append("- 唯一源帧: `by_source/frame_XXXXX.png`")
    L.append("- 映射明细: `mapping.csv` (Excel 可开, UTF-8 BOM) / `mapping.json` (全量)")
    L.append("- 重复明细: `duplicates.csv`")
    L.append("- 帧编号校验: 运行 `python3 -m contact_sheet verify --outdir . "
             "--masters <母版目录> [--layout layout.json]`")
    L.append("")
    path.write_text("\n".join(L), encoding="utf-8")
