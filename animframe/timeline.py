"""timeline.json / timeline.csv / timeline_sources.csv 的序列化。"""

from __future__ import annotations

import csv
import io
import json
from fractions import Fraction

from . import __version__
from .model import OutputRow, Source, Slot
from .schedule import ms_exact, ms_text


def _ms_num(f: Fraction) -> float:
    return float(f)


def _slot_record(slot: Slot, source: Source, output_index: int) -> dict:
    fr = source.frames[slot.source_index]
    cum0 = sum((x.delay_ms for x in source.frames[: slot.source_index]), Fraction(0))
    cum1 = cum0 + fr.delay_ms
    return {
        "slot_index": slot.slot_index,
        "output_index": output_index,
        "loop": slot.loop,
        "source_frame": slot.source_index,
        "source_frame_number": slot.source_frame_number,
        "delay_raw": fr.delay_raw_desc,
        "delay_ms_raw": {"ms": _ms_num(fr.raw_delay_ms), "exact": ms_exact(fr.raw_delay_ms)},
        "effective_delay_ms": {"ms": _ms_num(fr.delay_ms), "exact": ms_exact(fr.delay_ms)},
        "zero_delay_substituted": fr.zero_delay,
        "disposal": fr.disposal.label,
        "disposal_code_original": fr.disposal_code,
        "blend": fr.blend.label,
        "blend_code_original": fr.blend_code,
        "source_interval_ms": [ms_exact(cum0), ms_exact(cum1)],
        "kept_interval_source_ms": [ms_exact(slot.src_lo_ms), ms_exact(slot.src_hi_ms)],
        "kept_duration_ms": {"ms": _ms_num(slot.keep_ms), "exact": ms_exact(slot.keep_ms)},
        "timeline_interval_ms": [ms_exact(slot.t0_ms), ms_exact(slot.t1_ms)],
    }


def build_timeline_dict(
    source: Source,
    rows: list[OutputRow],
    slots: list[Slot],
    meta: dict,
    options: dict,
) -> dict:
    slot_to_output: dict[int, int] = {}
    frame_rows = []
    for row in rows:
        for s in row.sources:
            slot_to_output[s.slot_index] = row.index
        frame_rows.append(
            {
                "index": row.index,
                "file": row.file,
                "start_ms": _ms_num(row.t0_ms),
                "start_ms_exact": ms_exact(row.t0_ms),
                "end_ms": _ms_num(row.t1_ms),
                "end_ms_exact": ms_exact(row.t1_ms),
                "duration_ms": _ms_num(row.duration_ms),
                "duration_ms_exact": ms_exact(row.duration_ms),
                "image": {
                    "width": source.width,
                    "height": source.height,
                    "color": "RGBA",
                    "sha256": row.sha256,
                },
                "sources": [_slot_record(s, source, row.index) for s in row.sources],
            }
        )

    all_slot_records = [
        _slot_record(s, source, slot_to_output.get(s.slot_index, -1)) for s in slots
    ]

    return {
        "tool": "animframe",
        "tool_version": __version__,
        "schema_version": 1,
        "source": {
            "path": options.get("input_path", source.path),
            "format": source.fmt,
            "width": source.width,
            "height": source.height,
            "frame_count": len(source.frames),
            "container_loop_count": source.loop_count,
            "gif_background_index": source.background_index,
            "has_transparency": source.has_transparency,
            "sha256": source.sha256,
            "single_pass_duration_ms": {
                "ms": _ms_num(source.total_duration_ms),
                "exact": ms_exact(source.total_duration_ms),
            },
            "zero_delay_default_ms_exact": ms_exact(source.zero_delay_ms),
        },
        "options": {
            "start_ms": options.get("start_ms_text", "0"),
            "end_ms": options.get("end_ms_text", "full"),
            "plays": meta["plays"],
            "merge_same": meta["merge_same"],
        },
        "timing_rules": {
            "time_unit": "millisecond (internally Fraction exact)",
            "frame_interval": "frame i occupies half-open [cum[i], cum[i+1])",
            "switch_point": "at t == cum[k], frame k (the next frame) is selected",
            "clip_interval": "window [start,end) intersects frame intervals; edge frames keep only intersection length",
            "zero_delay": meta["zero_delay_rule"],
            "loop_expansion": "clip selection repeated N rounds; each round rendered from the initial canvas via the same deterministic state machine, so round first frame == single-play first frame",
            "merge": "when merge_same, adjacent expanded slots with identical flattened RGBA share one PNG; every source occurrence is retained in frames[].sources and sources[]",
        },
        "clip": {
            "start_ms_exact": meta["clip_start_ms_exact"],
            "end_ms_exact": meta["clip_end_ms_exact"],
            "kept_ms_exact": meta["clip_kept_ms_exact"],
            "expanded_total_ms_exact": meta["expanded_total_ms_exact"],
        },
        "counts": {
            "source_frames": meta["source_frame_count"],
            "clip_segments": meta["segment_count_in_clip"],
            "expanded_slots": meta["expanded_slot_count"],
            "output_pngs": meta["output_png_count"],
        },
        "frames": frame_rows,
        "sources": all_slot_records,
    }


def timeline_csv(timeline: dict) -> str:
    """每张输出 PNG 一行的主时间表。"""
    buf = io.StringIO()
    writer = csv.writer(buf, lineterminator="\n")
    writer.writerow(
        [
            "index",
            "file",
            "duration_ms",
            "start_ms",
            "end_ms",
            "sources_count",
            "source_frame_numbers",
            "loops",
            "disposals",
            "blends",
            "image_sha256",
        ]
    )
    for fr in timeline["frames"]:
        srcs = fr["sources"]
        writer.writerow(
            [
                fr["index"],
                fr["file"],
                fr["duration_ms_exact"],
                fr["start_ms_exact"],
                fr["end_ms_exact"],
                len(srcs),
                ";".join(str(s["source_frame_number"]) for s in srcs),
                ";".join(str(s["loop"]) for s in srcs),
                ";".join(s["disposal"] for s in srcs),
                ";".join(s["blend"] for s in srcs),
                fr["image"]["sha256"],
            ]
        )
    return buf.getvalue()


def sources_csv(timeline: dict) -> str:
    """每个原始来源片段一行的追溯表（合并/多轮时尤其重要）。"""
    buf = io.StringIO()
    writer = csv.writer(buf, lineterminator="\n")
    writer.writerow(
        [
            "slot_index",
            "output_index",
            "loop",
            "source_frame",
            "source_frame_number",
            "delay_raw",
            "delay_ms_raw_exact",
            "effective_delay_ms_exact",
            "zero_delay_substituted",
            "disposal",
            "blend",
            "source_start_ms",
            "source_end_ms",
            "kept_start_ms",
            "kept_end_ms",
            "kept_duration_ms",
            "timeline_start_ms",
            "timeline_end_ms",
        ]
    )
    for s in timeline["sources"]:
        writer.writerow(
            [
                s["slot_index"],
                s["output_index"],
                s["loop"],
                s["source_frame"],
                s["source_frame_number"],
                s["delay_raw"],
                s["delay_ms_raw"]["exact"],
                s["effective_delay_ms"]["exact"],
                "true" if s["zero_delay_substituted"] else "false",
                s["disposal"],
                s["blend"],
                s["source_interval_ms"][0],
                s["source_interval_ms"][1],
                s["kept_interval_source_ms"][0],
                s["kept_interval_source_ms"][1],
                s["kept_duration_ms"]["exact"],
                s["timeline_interval_ms"][0],
                s["timeline_interval_ms"][1],
            ]
        )
    return buf.getvalue()
