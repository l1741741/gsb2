"""结果导出：区间 CSV、完整 JSON、逐帧轨迹 JSON、留量切样 WAV 与清单。"""

from __future__ import annotations

import csv
import json
import os
import re
import shutil
from typing import Any, Dict, List, Optional, Sequence

from .wavio import WavData, cut_range, extract_cut, write_wav

CSV_HEADERS = [
    ("id", "区间ID"),
    ("category_zh", "类别"),
    ("stable", "是否稳定段"),
    ("start_sample", "起始采样"),
    ("end_sample", "结束采样"),
    ("start_s", "起始秒"),
    ("end_s", "结束秒"),
    ("duration_s", "时长秒"),
    ("primary_display", "推断结果"),
    ("primary_key", "标签键"),
    ("alternative_display", "近似候选"),
    ("candidates_text", "候选排序(分数)"),
    ("top_pcs_text", "音名证据排序"),
    ("bass_note", "听到的最低有效音"),
    ("bass_midi", "低音MIDI"),
    ("bass_consistency", "低音一致率"),
    ("top_score", "最佳候选分"),
    ("score_gap", "前两名分差"),
    ("confidence", "置信提示"),
    ("hints_text", "核听提示"),
]

CATEGORY_ORDER = {
    "chord": 0,
    "ambiguous": 1,
    "insufficient": 2,
    "single": 3,
    "silence": 4,
}


def _candidates_text(iv: Dict[str, Any], top_k: int = 5) -> str:
    parts = []
    for c in iv.get("candidates", [])[:top_k]:
        parts.append(f"{c['display']} {c['score']:.3f}")
    return "；".join(parts)


def _pcs_text(iv: Dict[str, Any], top_k: int = 6) -> str:
    parts = []
    for p in iv.get("top_pitch_classes", [])[:top_k]:
        parts.append(f"{p['pc']} {p['share'] * 100:.0f}%")
    return "；".join(parts)


def write_intervals_csv(path: str, result: Dict[str, Any]) -> str:
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    intervals = sorted(result["intervals"], key=lambda iv: iv["start_sample"])
    # utf-8-sig 方便 Excel 直接打开中文
    with open(path, "w", encoding="utf-8-sig", newline="") as fh:
        writer = csv.writer(fh)
        writer.writerow([zh for _, zh in CSV_HEADERS])
        for iv in intervals:
            row = {
                **iv,
                "candidates_text": _candidates_text(iv),
                "top_pcs_text": _pcs_text(iv),
                "hints_text": " | ".join(iv.get("hints", [])),
                "stable": "是" if iv.get("stable") else "否",
                "alternative_display": iv.get("alternative_display") or "",
            }
            writer.writerow([row.get(key, "") for key, _ in CSV_HEADERS])
    return path


def write_result_json(path: str, result: Dict[str, Any]) -> str:
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(result, fh, ensure_ascii=False, indent=2)
    return path


def write_frame_trace_json(path: str, result: Dict[str, Any]) -> str:
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(result["trace"], fh, ensure_ascii=False)
    return path


def safe_slug(text: str) -> str:
    """把标签/音名变成文件名安全片段：C#:maj -> Csharpmaj。"""
    t = text.replace(":", "").replace("#", "sharp").replace("/", "-")
    t = re.sub(r"[^A-Za-z0-9_\-]+", "_", t)
    return t.strip("_") or "x"


def copy_source_wav(wav_path: Optional[str], out_dir: str, dest_name: str = "source.wav") -> Optional[str]:
    if not wav_path or not os.path.exists(wav_path):
        return None
    dest = os.path.join(out_dir, dest_name)
    if os.path.abspath(wav_path) != os.path.abspath(dest):
        os.makedirs(out_dir, exist_ok=True)
        shutil.copyfile(wav_path, dest)
    return dest_name


def export_cuts(
    wav: WavData,
    result: Dict[str, Any],
    out_dir: str,
    pad_ms: float = 250.0,
    include_categories: Optional[Sequence[str]] = None,
) -> List[Dict[str, Any]]:
    """为区间切带前后留量的短 WAV，并写出切样清单（含首尾实际取段）。"""
    cuts_dir = os.path.join(out_dir, "cuts")
    os.makedirs(cuts_dir, exist_ok=True)
    if include_categories is None:
        include_categories = ("chord", "ambiguous", "insufficient", "single")
    pad_samples = int(round(wav.sample_rate * pad_ms / 1000.0))

    manifest: List[Dict[str, Any]] = []
    for iv in sorted(result["intervals"], key=lambda x: x["start_sample"]):
        if iv["category"] not in include_categories:
            continue
        cut = cut_range(
            wav.n_samples,
            iv["start_sample"],
            iv["end_sample"],
            pad_head=pad_samples,
            pad_tail=pad_samples,
        )
        slug_parts = [iv["id"], iv["category"], safe_slug(iv["primary_key"])]
        if iv.get("bass_note"):
            slug_parts.append("bass-" + safe_slug(iv["bass_note"]))
        fname = "_".join(slug_parts) + ".wav"
        fpath = os.path.join(cuts_dir, fname)
        segment = extract_cut(wav.samples, cut)
        write_wav(fpath, segment, wav.sample_rate)

        entry = {
            "interval_id": iv["id"],
            "category": iv["category"],
            "primary_display": iv["primary_display"],
            "bass_note": iv.get("bass_note"),
            "file": os.path.join("cuts", fname),
            "pad_ms": pad_ms,
            "pad_samples_each_side": pad_samples,
            "interval_start_sample": iv["start_sample"],
            "interval_end_sample": iv["end_sample"],
            "requested_start_sample": cut.requested_start,
            "requested_end_sample": cut.requested_end,
            "actual_start_sample": cut.actual_start,
            "actual_end_sample": cut.actual_end,
            "clamped_head": cut.clamped_head,
            "clamped_tail": cut.clamped_tail,
            "cut_n_samples": cut.actual_end - cut.actual_start,
            "cut_duration_s": round((cut.actual_end - cut.actual_start) / wav.sample_rate, 4),
            "source_sample_rate": wav.sample_rate,
        }
        manifest.append(entry)

    manifest_path = os.path.join(cuts_dir, "cut_manifest.json")
    with open(manifest_path, "w", encoding="utf-8") as fh:
        json.dump(
            {
                "note": "actual_* 为留量夹到输入首尾后实际切取的采样段；clamped_head/tail 表示留量在输入首尾被截断。",
                "pad_ms": pad_ms,
                "source_n_samples": wav.n_samples,
                "source_sample_rate": wav.sample_rate,
                "cuts": manifest,
            },
            fh, ensure_ascii=False, indent=2,
        )

    csv_path = os.path.join(cuts_dir, "cut_manifest.csv")
    if manifest:
        keys = list(manifest[0].keys())
        with open(csv_path, "w", encoding="utf-8-sig", newline="") as fh:
            writer = csv.DictWriter(fh, fieldnames=keys)
            writer.writeheader()
            for e in manifest:
                writer.writerow(e)
    return manifest
