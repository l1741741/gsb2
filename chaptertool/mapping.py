"""核心映射：节目章节 × 剪段 → 成片真实帧上的导出章节。

坐标约定
--------
* 章节表时间与剪段 ``src_*`` 都是「节目时钟」秒；
* 剪段 ``out_*`` 是「成片时间轴」秒，t=0 对应成片第一可见帧；
* 探测到的帧 PTS 若带非零容器起点，默认减去第一帧 PTS（``time_origin='first-frame'``）；
  ``time_origin='container'`` 时直接使用容器原始 PTS。

映射对每个「章节区间 × 剪段源区间」的重叠块做线性重映射（支持变速/帧率转换，
正常剪辑比率为 1），再把目标时间吸附到最近的真实帧。每个重叠块产生一条
对照表记录（piece）；同一源区间被多个剪段引用（重放）时自然产生多条、
落在不同成片位置的记录，各自成为可跳转章节。

导出章节按「吸附后的帧」分组：同一帧上的多个标题合并为一条 ffmpeg 章节
（标题以 `` / `` 连接），因为 MP4 章节表只存起点、末章终点由后续起点推导，
重复起点会被读回成零长章节。分组后的章节起点严格递增，每条都有正长度。
"""

from __future__ import annotations

import bisect
from typing import Any

from .model import Chapter, Segment
from .probe import VideoProbe
from .timeparse import to_microseconds

EPS = 1e-6
TITLE_JOINER = " / "


# ---------------------------------------------------------------------------
# 帧吸附
# ---------------------------------------------------------------------------


def snap_to_frame(frame_times: list[float], target: float) -> dict[str, Any]:
    """把目标时间吸附到最近的真实帧；并列时取较早帧。

    返回帧序号、帧时间、带符号落帧差（帧时间 - 目标）。
    """
    if not frame_times:
        raise ValueError("没有可用帧时间")
    i = bisect.bisect_left(frame_times, target)
    candidates: list[int] = []
    if i < len(frame_times):
        candidates.append(i)
    if i > 0:
        candidates.append(i - 1)
    best = min(candidates, key=lambda j: (abs(frame_times[j] - target), j))
    ft = frame_times[best]
    return {
        "frame_index": best,
        "frame_time": ft,
        "delta_sec": ft - target,
        "clamped": target < frame_times[0] - EPS or target > frame_times[-1] + EPS,
    }


def local_frame_interval(frame_times: list[float], index: int, fallback: float) -> float:
    """返回某帧附近的实际帧间隔（VFR 下逐帧不同）。"""
    if index + 1 < len(frame_times):
        d = frame_times[index + 1] - frame_times[index]
        if d > EPS:
            return d
    if index > 0:
        d = frame_times[index] - frame_times[index - 1]
        if d > EPS:
            return d
    return fallback or 1.0 / 30.0


# ---------------------------------------------------------------------------
# 计划构建
# ---------------------------------------------------------------------------


def build_plan(
    video: VideoProbe,
    chapters: list[Chapter],
    segments: list[Segment],
    *,
    table_findings: list[dict[str, Any]] | None = None,
    program_duration: float | None = None,
    time_origin: str = "first-frame",
    include_transitions: bool = False,
) -> dict[str, Any]:
    """生成完整映射计划（纯数据字典，可直接 JSON 序列化）。"""
    findings: list[dict[str, Any]] = list(table_findings or [])

    coordinate = "raw" if time_origin == "container" else "rel"
    frame_times = video.frame_times(coordinate)
    coord_label = "容器PTS" if coordinate == "raw" else "相对首帧时间轴"

    if time_origin == "first-frame" and video.base_pts > 1e-6:
        findings.append({
            "code": "nonzero_start", "severity": "info",
            "message": f"成片带非零起点：第一可见帧 PTS={video.base_pts:.6f}s，"
                       f"已按第一可见帧归一化为时间轴 0 点（{coord_label}）。",
            "details": {"base_pts": video.base_pts, "container_start": video.container_start},
        })

    seg_dicts = [s.to_dict() for s in segments]
    ch_dicts = [c.to_dict() for c in chapters]

    # ---- 1. 成片区间争用（两两重叠；端点相接不算争用） --------------------
    overlap_pairs: list[dict[str, Any]] = []
    for i in range(len(segments)):
        a = segments[i]
        for j in range(i + 1, len(segments)):
            b = segments[j]
            lo = max(a.out_start, b.out_start)
            hi = min(a.out_end, b.out_end)
            if hi - lo > EPS:
                overlap_pairs.append({
                    "a": a.id, "b": b.id,
                    "overlap_start": round(lo, 9), "overlap_end": round(hi, 9),
                    "overlap_seconds": round(hi - lo, 9),
                })
    for pair in overlap_pairs:
        findings.append({
            "code": "output_interval_overlap", "severity": "error",
            "message": f"剪段 {pair['a']} 与 {pair['b']} 争用同一成片区间 "
                       f"[{pair['overlap_start']:.3f}, {pair['overlap_end']:.3f})"
                       f"（重叠 {pair['overlap_seconds']:.3f}s），成片时间映射有歧义。",
            "details": pair,
        })

    # ---- 2. 成片时间轴覆盖缺口 --------------------------------------------
    valid_out = sorted((s.out_start, s.out_end, s.id) for s in segments)
    merged: list[list[float]] = []
    for os_, oe, _sid in valid_out:
        if merged and os_ <= merged[-1][1] + EPS:
            merged[-1][1] = max(merged[-1][1], oe)
        else:
            merged.append([os_, oe])
    if merged and merged[0][0] > EPS:
        findings.append({
            "code": "uncovered_final_range", "severity": "warning",
            "message": f"成片开头 [0, {merged[0][0]:.3f}) 没有任何剪段覆盖。",
            "details": {"range": [0.0, round(merged[0][0], 9)], "where": "head"},
        })
    for k in range(len(merged) - 1):
        gap_lo, gap_hi = merged[k][1], merged[k + 1][0]
        if gap_hi - gap_lo > EPS:
            findings.append({
                "code": "uncovered_final_range", "severity": "warning",
                "message": f"成片区间 [{gap_lo:.3f}, {gap_hi:.3f}) 没有剪段覆盖（缺口 "
                           f"{gap_hi - gap_lo:.3f}s）。",
                "details": {"range": [round(gap_lo, 9), round(gap_hi, 9)], "where": "between_segments"},
            })
    if merged:
        last_out_end = merged[-1][1]
        video_span = video.format_duration if coordinate == "raw" and video.format_duration else (
            video.format_duration - video.base_pts if video.format_duration else video.last_frame_end_rel
        )
        if last_out_end > video_span + 0.1:
            findings.append({
                "code": "segment_beyond_video", "severity": "warning",
                "message": f"剪段表最大成片终点 {last_out_end:.3f}s 超出探测到的视频时长 "
                           f"{video_span:.3f}s 超过 0.1s，部分界线可能落在视频之外。",
                "details": {"last_out_end": last_out_end, "video_duration": video_span},
            })

    # ---- 3. 源区间复用 / 重放分组（同一源区间出现多次 = 重放） -------------
    source_segs = [s for s in segments if not s.is_transition]
    replay_groups: list[dict[str, Any]] = []
    interval_to_segs: dict[tuple[float, float], list[Segment]] = {}
    for s in source_segs:
        key = (round(s.src_start, 9), round(s.src_end, 9))  # type: ignore[arg-type]
        interval_to_segs.setdefault(key, []).append(s)
    replay_group_of: dict[str, str] = {}
    rg_index = 0
    for (ss, se), group in interval_to_segs.items():
        if len(group) >= 2:
            rg_index += 1
            gid = f"RG{rg_index}"
            ordered = sorted(group, key=lambda s: (s.out_start, s.order))
            members = []
            for occ, s in enumerate(ordered, start=1):
                replay_group_of[s.id] = gid
                members.append({"segment_id": s.id, "occurrence": occ,
                                "out_start": s.out_start, "out_end": s.out_end})
            replay_groups.append({
                "replay_group": gid,
                "src_start": ss, "src_end": se,
                "occurrences": members,
            })
            findings.append({
                "code": "replay_interval", "severity": "info",
                "message": f"源区间 [{ss:.3f}, {se:.3f}) 被 {len(group)} 个剪段引用"
                           f"（{', '.join(m['segment_id'] for m in members)}），"
                           f"重放的每一处都会生成独立可跳转章节。",
                "details": {"replay_group": gid, "src_range": [ss, se], "occurrences": members},
            })
    # 源区间部分重叠但不完全相同的复用（可能是另一种重放/借用）
    for i in range(len(source_segs)):
        for j in range(i + 1, len(source_segs)):
            a, b = source_segs[i], source_segs[j]
            lo = max(a.src_start, b.src_start)  # type: ignore[arg-type]
            hi = min(a.src_end, b.src_end)      # type: ignore[arg-type]
            if hi - lo > EPS and (a.id not in replay_group_of or b.id not in replay_group_of):
                findings.append({
                    "code": "source_range_overlap", "severity": "info",
                    "message": f"剪段 {a.id} 与 {b.id} 的源区间在节目时钟上重叠 "
                               f"[{lo:.3f}, {hi:.3f})（非完全相同的重放），请确认是否有意复用。",
                    "details": {"a": a.id, "b": b.id, "overlap": [round(lo, 9), round(hi, 9)]},
                })

    # 源覆盖并集（节目时钟），用于判断章节是否被完全剪掉 / 部分剪失
    src_union = _merge_intervals(
        [(s.src_start, s.src_end) for s in source_segs]  # type: ignore[arg-type]
    )

    # ---- 4. 推导每个章节的完整区间（end 缺省 → 下一章节起点 / 节目总长） ----
    chapter_intervals: list[dict[str, Any]] = []
    for idx, ch in enumerate(chapters):
        end = ch.end
        if end is None:
            later = [c.start for c in chapters if c.start > ch.start + EPS]
            if later:
                end = min(later)
            elif program_duration is not None:
                end = program_duration
            elif src_union:
                end = src_union[-1][1]
            else:
                end = ch.start + 1.0
        if end <= ch.start + EPS:
            findings.append({
                "code": "chapter_invalid", "severity": "error",
                "message": f"章节 {ch.id}《{ch.title}》区间长度非正: start={ch.start}, end={end}。",
                "details": {"chapter_id": ch.id},
            })
        chapter_intervals.append({"chapter": ch, "end": float(end)})

    # ---- 5. 逐章节 × 逐剪段映射 -------------------------------------------
    pieces: list[dict[str, Any]] = []
    piece_seq_by_chapter: dict[str, int] = {}
    total_pieces_by_chapter: dict[str, int] = {}
    # 先统计每章会产生多少 piece（用于 piece_index/piece_count 展示）
    for ci in chapter_intervals:
        ch = ci["chapter"]
        ce = ci["end"]
        count = 0
        for seg in sorted(segments, key=lambda s: (s.out_start, s.order)):
            if seg.is_transition:
                continue
            a = max(ch.start, seg.src_start)  # type: ignore[arg-type]
            b = min(ce, seg.src_end)          # type: ignore[arg-type]
            if b - a > EPS:
                count += 1
        total_pieces_by_chapter[ch.id] = count

    for ci in chapter_intervals:
        ch: Chapter = ci["chapter"]
        ce: float = ci["end"]
        ch_pieces: list[dict[str, Any]] = []
        for seg in sorted(segments, key=lambda s: (s.out_start, s.order)):
            if seg.is_transition:
                continue
            ss, se = seg.src_start, seg.src_end  # type: ignore[assignment]
            a = max(ch.start, ss)
            b = min(ce, se)
            if b - a <= EPS:
                continue
            src_dur = se - ss
            out_dur = seg.out_end - seg.out_start
            ratio = out_dur / src_dur if src_dur > EPS else 1.0

            def map_out(x: float) -> float:
                return seg.out_start + (x - ss) * ratio

            t_start = map_out(a)
            t_end = map_out(b)
            snap_s = snap_to_frame(frame_times, t_start)
            snap_e = snap_to_frame(frame_times, t_end)
            interval_here = local_frame_interval(
                frame_times, snap_s["frame_index"], video.median_interval
            )
            piece = {
                "piece_id": f"{ch.id}::{seg.id}",
                "chapter_id": ch.id,
                "chapter_title": ch.title,
                "chapter_start_program": ch.start,
                "chapter_end_program": ce,
                "piece_index": piece_seq_by_chapter.get(ch.id, 0) + 1,
                "piece_count": total_pieces_by_chapter.get(ch.id, 1),
                "segment_id": seg.id,
                "segment_label": seg.label,
                "segment_order": seg.order,
                "source_file": seg.source_file,
                "replay_group": replay_group_of.get(seg.id),
                "replay_occurrence": next(
                    (m["occurrence"] for rg in replay_groups
                     for m in rg["occurrences"] if m["segment_id"] == seg.id),
                    None,
                ),
                "src_range": [ss, se],
                "overlap_src_range": [round(a, 9), round(b, 9)],
                "out_range_table": [seg.out_start, seg.out_end],
                "map_target_start": round(t_start, 9),
                "map_target_end": round(t_end, 9),
                "ratio": round(ratio, 9),
                "snap_start_frame": snap_s["frame_index"],
                "snap_start_pts_raw": round(video.frames[snap_s["frame_index"]].pts_raw, 9),
                "snap_start_time": round(snap_s["frame_time"], 9),
                "snap_start_delta_sec": round(snap_s["delta_sec"], 9),
                "snap_end_frame": snap_e["frame_index"],
                "snap_end_pts_raw": round(video.frames[snap_e["frame_index"]].pts_raw, 9),
                "snap_end_time": round(snap_e["frame_time"], 9),
                "snap_end_delta_sec": round(snap_e["delta_sec"], 9),
                "local_frame_interval_sec": round(interval_here, 9),
                "coordinate": coordinate,
                "status": "mapped",
                "notes": [],
            }
            if snap_s["clamped"] or snap_e["clamped"]:
                piece["notes"].append("映射界线超出探测帧 PTS 范围，已吸附到最近帧")
                clamped_desc = []
                if snap_s["clamped"]:
                    clamped_desc.append(f"起点目标 {t_start:.6f}s→帧 {snap_s['frame_index']}")
                if snap_e["clamped"]:
                    clamped_desc.append(f"终点目标 {t_end:.6f}s→帧 {snap_e['frame_index']}")
                findings.append({
                    "code": "boundary_clamped", "severity": "info",
                    "message": f"章节 {ch.id}《{ch.title}》在剪段 {seg.id} 的界线落在末帧 PTS 附近"
                               f"（{'；'.join(clamped_desc)}），已吸附到真实帧，不会产生零长章节。",
                    "details": {"piece_id": piece["piece_id"],
                                "target_start": t_start, "target_end": t_end,
                                "start_frame": snap_s["frame_index"],
                                "end_frame": snap_e["frame_index"]},
                })
            if abs(snap_s["delta_sec"]) > interval_here * 0.6 and not snap_s["clamped"]:
                piece["notes"].append("落帧差超过本地帧间隔的 60%，请核对时间基准")
            ch_pieces.append(piece)
            pieces.append(piece)
        piece_seq_by_chapter[ch.id] = len(ch_pieces)

        # 章节在节目时钟上的覆盖情况：无任何重叠 => 完全剪掉；有缺口 => 部分剪失
        covered = _merge_intervals([
            (max(ch.start, lo), min(ce, hi))
            for lo, hi in src_union
            if min(ce, hi) - max(ch.start, lo) > EPS
        ])
        gaps = _subtract_intervals(ch.start, ce, covered)
        if not ch_pieces:
            findings.append({
                "code": "chapter_cut_away", "severity": "warning",
                "message": f"章节 {ch.id}《{ch.title}》（节目时钟 "
                           f"[{ch.start:.3f}, {ce:.3f})）与任何保留源区间都不重叠，"
                           f"已被完全剪掉，成片中没有对应章节。",
                "details": {"chapter_id": ch.id, "title": ch.title,
                            "program_range": [ch.start, ce]},
            })
        elif gaps:
            findings.append({
                "code": "chapter_partially_cut", "severity": "warning",
                "message": f"章节 {ch.id}《{ch.title}》有 {len(gaps)} 段节目时间未被任何剪段保留"
                           f"（{_fmt_ranges(gaps)}），已按保留部分逐段映射。",
                "details": {"chapter_id": ch.id, "gaps": gaps},
            })

    # ---- 6. 无来源过场记录 + 可选过场章节 ---------------------------------
    transition_entries: list[dict[str, Any]] = []
    for seg in segments:
        if not seg.is_transition:
            continue
        snap = snap_to_frame(frame_times, seg.out_start)
        findings.append({
            "code": "sourceless_transition", "severity": "info",
            "message": f"无来源过场剪段 {seg.id}《{seg.label}》占据成片区间 "
                       f"[{seg.out_start:.3f}, {seg.out_end:.3f})，不对应任何源素材/节目章节；"
                       f"其首帧为交付片第 {snap['frame_index']} 帧（{snap['frame_time']:.6f}s）。",
            "details": {
                "segment_id": seg.id, "label": seg.label,
                "out_range": [seg.out_start, seg.out_end],
                "first_frame_index": snap["frame_index"],
                "first_frame_time": round(snap["frame_time"], 9),
                "title": seg.title,
            },
        })
        if seg.emit_chapter or include_transitions:
            entry = _make_entry(
                kind="transition", title=seg.title or f"过场 {seg.id}",
                frame_index=snap["frame_index"], frame_time=snap["frame_time"],
                target=seg.out_start, source_ref=seg.id, order=seg.order,
                coordinate=coordinate,
            )
            entry["segment_id"] = seg.id
            transition_entries.append(entry)

    # ---- 7. 组装导出章节：按帧分组，同帧多标题合并 -------------------------
    entries: list[dict[str, Any]] = []
    for p in pieces:
        entries.append(_make_entry(
            kind="chapter", title=p["chapter_title"],
            frame_index=p["snap_start_frame"], frame_time=frame_times[p["snap_start_frame"]],
            target=p["map_target_start"], source_ref=p["piece_id"],
            order=p["segment_order"] * 1000 + p["piece_index"],
            coordinate=coordinate, piece=p,
        ))
    entries.extend(transition_entries)
    entries.sort(key=lambda e: (e["frame_index"], e["target_time"], e["order"]))

    groups: list[list[dict[str, Any]]] = []
    for e in entries:
        if groups and groups[-1][0]["frame_index"] == e["frame_index"]:
            groups[-1].append(e)
        else:
            groups.append([e])

    last_group_end = video.last_frame_end_rel if coordinate == "rel" else (
        video.frames[-1].pts_raw + max(video.median_interval, video.frames[-1].duration or 0)
    )
    if coordinate == "rel" and video.format_duration and video.format_duration > last_group_end:
        # 容器报告的媒体时长（常含音轨/末帧持有时间）是最后一章终点的最佳上界，
        # 避免末帧 PTS 之后的一小段被裁掉、也避免末章过短。
        last_group_end = float(video.format_duration)
    export_chapters: list[dict[str, Any]] = []
    same_frame_groups: list[dict[str, Any]] = []
    for gi, group in enumerate(groups):
        frame_idx = group[0]["frame_index"]
        start_sec = frame_times[frame_idx]
        if gi + 1 < len(groups):
            end_sec = frame_times[groups[gi + 1][0]["frame_index"]]
        else:
            end_sec = last_group_end
        # 理论上 end > start；用微秒整数兜底，保证绝不出现零长章节
        start_us = to_microseconds(start_sec)
        end_us = to_microseconds(end_sec)
        if end_us <= start_us:
            end_us = start_us + 1
        titles = [e["title"] for e in group]
        merged_title = TITLE_JOINER.join(titles)
        ec = {
            "export_index": len(export_chapters),
            "title": merged_title,
            "titles_per_entry": titles,
            "merged": len(group) > 1,
            "frame_index": frame_idx,
            "start_time_sec": round(start_us / 1_000_000, 6),
            "end_time_sec": round(end_us / 1_000_000, 6),
            "start_us": start_us,
            "end_us": end_us,
            "coordinate": coordinate,
            "entries": [
                {
                    "kind": e["kind"], "title": e["title"],
                    "source_ref": e["source_ref"],
                    "chapter_id": e.get("chapter_id"),
                    "segment_id": e.get("segment_id"),
                }
                for e in group
            ],
        }
        export_chapters.append(ec)
        if len(group) > 1:
            same_frame_groups.append({
                "frame_index": frame_idx,
                "time_sec": round(start_sec, 9),
                "titles": titles,
                "source_refs": [e["source_ref"] for e in group],
                "export_title": merged_title,
            })
            findings.append({
                "code": "same_frame_titles", "severity": "info",
                "message": f"第 {frame_idx} 帧（{start_sec:.6f}s）上有 {len(group)} 个标题"
                           f"（{'；'.join(titles)}），已合并为一条章节《{merged_title}》，"
                           f"各标题在对照表中保留独立记录。",
                "details": {"frame_index": frame_idx, "titles": titles},
            })

    error_count = sum(1 for f in findings if f["severity"] == "error")
    warning_count = sum(1 for f in findings if f["severity"] == "warning")
    info_count = sum(1 for f in findings if f["severity"] == "info")

    # 对照表行（piece 行 + 过场行），顺序与 CSV 一致
    table_rows = _build_csv_rows(pieces, transition_entries, export_chapters)

    return {
        "tool": "chaptertool",
        "version": "1.0.0",
        "video": video.to_dict(),
        "coordinate": coordinate,
        "coordinate_label": coord_label,
        "program_duration": program_duration,
        "chapters_input": ch_dicts,
        "segments_input": seg_dicts,
        "pieces": pieces,
        "transition_entries": transition_entries,
        "export_chapters": export_chapters,
        "same_frame_groups": same_frame_groups,
        "replay_groups": replay_groups,
        "findings": findings,
        "table_rows": table_rows,
        "counts": {
            "chapters_input": len(chapters),
            "segments_input": len(segments),
            "source_segments": len(source_segs),
            "transition_segments": len([s for s in segments if s.is_transition]),
            "mapping_pieces": len(pieces),
            "export_chapters": len(export_chapters),
            "same_frame_merges": len(same_frame_groups),
            "replay_groups": len(replay_groups),
            "errors": error_count,
            "warnings": warning_count,
            "infos": info_count,
        },
        "blocked": error_count > 0,
    }


def _make_entry(*, kind: str, title: str, frame_index: int, frame_time: float,
                target: float, source_ref: str, order: int, coordinate: str,
                piece: dict[str, Any] | None = None) -> dict[str, Any]:
    entry = {
        "kind": kind, "title": title, "frame_index": frame_index,
        "frame_time": frame_time, "target_time": target,
        "source_ref": source_ref, "order": order, "coordinate": coordinate,
    }
    if piece is not None:
        entry["chapter_id"] = piece["chapter_id"]
        entry["segment_id"] = piece["segment_id"]
    return entry


# ---------------------------------------------------------------------------
# 区间工具
# ---------------------------------------------------------------------------


def _merge_intervals(intervals: list[tuple[float, float]]) -> list[list[float]]:
    cleaned = [(lo, hi) for lo, hi in intervals if hi - lo > EPS]
    cleaned.sort()
    merged: list[list[float]] = []
    for lo, hi in cleaned:
        if merged and lo <= merged[-1][1] + EPS:
            merged[-1][1] = max(merged[-1][1], hi)
        else:
            merged.append([lo, hi])
    return merged


def _subtract_intervals(lo: float, hi: float, covered: list[list[float]]) -> list[list[float]]:
    gaps: list[list[float]] = []
    cursor = lo
    for c_lo, c_hi in covered:
        if c_lo > cursor + EPS:
            gaps.append([round(cursor, 9), round(min(c_lo, hi), 9)])
        cursor = max(cursor, c_hi)
        if cursor >= hi - EPS:
            break
    if cursor < hi - EPS:
        gaps.append([round(cursor, 9), round(hi, 9)])
    return gaps


def _fmt_ranges(ranges: list[list[float]]) -> str:
    return ", ".join(f"[{a:.3f},{b:.3f})" for a, b in ranges)


# ---------------------------------------------------------------------------
# CSV 对照表行
# ---------------------------------------------------------------------------

CSV_COLUMNS = [
    "row_type", "chapter_id", "chapter_title", "piece_index", "piece_count",
    "segment_id", "segment_label", "replay_group", "replay_occurrence",
    "source_file", "src_start", "src_end", "overlap_src_start", "overlap_src_end",
    "out_start_table", "out_end_table",
    "map_target_start_sec", "map_target_end_sec",
    "snap_start_frame", "snap_start_pts_raw", "snap_start_time_sec", "snap_start_delta_sec",
    "snap_end_frame", "snap_end_pts_raw", "snap_end_time_sec", "snap_end_delta_sec",
    "local_frame_interval_sec",
    "export_chapter_index", "export_title", "export_start_us", "export_end_us",
    "coordinate", "status", "notes",
]


def _build_csv_rows(pieces: list[dict[str, Any]], transition_entries: list[dict[str, Any]],
                    export_chapters: list[dict[str, Any]]) -> list[dict[str, Any]]:
    # piece_id / transition source_ref -> export chapter index
    ref_to_export: dict[str, tuple[int, str, int, int]] = {}
    for ec in export_chapters:
        for member in ec["entries"]:
            ref_to_export[member["source_ref"]] = (
                ec["export_index"], ec["title"], ec["start_us"], ec["end_us"]
            )

    rows: list[dict[str, Any]] = []
    for p in pieces:
        ex = ref_to_export.get(p["piece_id"], ("", "", "", ""))
        rows.append({
            "row_type": "chapter_piece",
            "chapter_id": p["chapter_id"],
            "chapter_title": p["chapter_title"],
            "piece_index": p["piece_index"],
            "piece_count": p["piece_count"],
            "segment_id": p["segment_id"],
            "segment_label": p["segment_label"],
            "replay_group": p["replay_group"] or "",
            "replay_occurrence": p["replay_occurrence"] if p["replay_occurrence"] is not None else "",
            "source_file": p["source_file"] or "",
            "src_start": p["src_range"][0],
            "src_end": p["src_range"][1],
            "overlap_src_start": p["overlap_src_range"][0],
            "overlap_src_end": p["overlap_src_range"][1],
            "out_start_table": p["out_range_table"][0],
            "out_end_table": p["out_range_table"][1],
            "map_target_start_sec": p["map_target_start"],
            "map_target_end_sec": p["map_target_end"],
            "snap_start_frame": p["snap_start_frame"],
            "snap_start_pts_raw": p["snap_start_pts_raw"],
            "snap_start_time_sec": p["snap_start_time"],
            "snap_start_delta_sec": p["snap_start_delta_sec"],
            "snap_end_frame": p["snap_end_frame"],
            "snap_end_pts_raw": p["snap_end_pts_raw"],
            "snap_end_time_sec": p["snap_end_time"],
            "snap_end_delta_sec": p["snap_end_delta_sec"],
            "local_frame_interval_sec": p["local_frame_interval_sec"],
            "export_chapter_index": ex[0],
            "export_title": ex[1],
            "export_start_us": ex[2],
            "export_end_us": ex[3],
            "coordinate": p["coordinate"],
            "status": p["status"],
            "notes": "；".join(p["notes"]),
        })
    for t in transition_entries:
        ex = ref_to_export.get(t["source_ref"], ("", "", "", ""))
        rows.append({
            "row_type": "sourceless_transition",
            "chapter_id": "",
            "chapter_title": "",
            "piece_index": "",
            "piece_count": "",
            "segment_id": t.get("segment_id") or t["source_ref"],
            "segment_label": "",
            "replay_group": "",
            "replay_occurrence": "",
            "source_file": "",
            "src_start": "", "src_end": "",
            "overlap_src_start": "", "overlap_src_end": "",
            "out_start_table": "", "out_end_table": "",
            "map_target_start_sec": round(t["target_time"], 9),
            "map_target_end_sec": "",
            "snap_start_frame": t["frame_index"],
            "snap_start_pts_raw": "",
            "snap_start_time_sec": round(t["frame_time"], 9),
            "snap_start_delta_sec": round(t["frame_time"] - t["target_time"], 9),
            "snap_end_frame": "", "snap_end_pts_raw": "",
            "snap_end_time_sec": "", "snap_end_delta_sec": "",
            "local_frame_interval_sec": "",
            "export_chapter_index": ex[0],
            "export_title": ex[1],
            "export_start_us": ex[2],
            "export_end_us": ex[3],
            "coordinate": t["coordinate"],
            "status": "sourceless_transition",
            "notes": "无来源素材的过场剪段",
        })
    return rows
