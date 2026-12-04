"""批处理编排：找文件 → 逐个检测 → 生成核对图 → 汇总报告。

单个视频失败只记录原因并继续后续文件，最后统一写报告。
"""

from __future__ import annotations

import json
import os
from dataclasses import asdict

from .config import ScanConfig
from .contact_sheet import build_contact_sheet
from .detector import Candidate, ScanResult
from .ffmpeg_wrap import gray_stream, read_gray_frames

VIDEO_EXTS = {".mp4", ".mov", ".m4v", ".mkv", ".avi", ".webm", ".m2ts", ".ts"}


def discover_videos(inputs: list[str], recursive: bool) -> list[str]:
    """展开命令行给的文件/目录列表，去重并排序。"""
    found: list[str] = []
    for item in inputs:
        if os.path.isdir(item):
            if recursive:
                for root, _dirs, files in os.walk(item):
                    for name in sorted(files):
                        if os.path.splitext(name)[1].lower() in VIDEO_EXTS:
                            found.append(os.path.join(root, name))
            else:
                for name in sorted(os.listdir(item)):
                    full = os.path.join(item, name)
                    if (os.path.isfile(full)
                            and os.path.splitext(name)[1].lower() in VIDEO_EXTS):
                        found.append(full)
        elif os.path.isfile(item):
            found.append(item)
        else:
            raise FileNotFoundError(f"输入路径不存在：{item}")
    # 去重并保持稳定顺序
    seen: set[str] = set()
    unique = []
    for path in found:
        ap = os.path.abspath(path)
        if ap not in seen:
            seen.add(ap)
            unique.append(path)
    return unique


def make_contact_sheets(result: ScanResult, cfg: ScanConfig,
                        sheet_dir: str) -> int:
    """为所有候选生成核对图；第二次解码，仅缓存候选涉及的灰度帧。

    返回成功生成的图片数。
    """
    if not result.candidates or result.error:
        return 0

    wanted: set[int] = set()
    for cand in result.candidates:
        wanted.add(cand.anchor_index)
        if cand.break_index is not None:
            wanted.add(cand.break_index)
        if cand.anchor_index - 1 >= 0:
            wanted.add(cand.anchor_index - 1)

    frame_size = result.analysis_w * result.analysis_h
    proc = gray_stream(result.path, result.crop, cfg.analysis_width,
                       effective_width=result.analysis_w)
    grays: dict[int, bytes] = {}
    for idx, frame in enumerate(read_gray_frames(proc, frame_size)):
        if idx in wanted:
            grays[idx] = frame
        if idx > max(wanted):
            break

    count = 0
    for cand in result.candidates:
        # 检测阶段已保存锚点帧，即使二次解码截断也能渲染中段
        grays.setdefault(cand.anchor_index,
                         result.anchor_grays.get(cand.anchor_index, b""))
        try:
            path = build_contact_sheet(
                result, cand, grays, sheet_dir,
                cfg.contact_frame_width, cfg.analysis_width,
            )
            cand.contact_sheet = os.path.relpath(path, os.path.dirname(sheet_dir))
            count += 1
        except Exception as exc:  # 拼图失败不拖垮整批
            result.warnings.append(
                f"候选 @{cand.start_time:.2f}s 核对图生成失败：{exc}"
            )
    return count


def result_to_dict(result: ScanResult) -> dict:
    data = {
        "file": result.path,
        "width": result.width,
        "height": result.height,
        "frame_rate_type": "VFR 可变帧率" if result.is_vfr else "CFR 固定帧率",
        "frame_count": result.frame_count,
        "duration": round(result.duration, 3) if result.duration is not None else None,
        "warnings": result.warnings,
        "error": result.error,
        "candidates": [_candidate_dict(c) for c in result.candidates],
    }
    return data


def _candidate_dict(cand: Candidate) -> dict:
    loc = cand.max_change_location
    return {
        "start_time": round(cand.start_time, 3),
        "end_time": round(cand.end_time, 3),
        "duration": round(cand.duration, 3),
        "frame_count": cand.frame_count,
        "anchor_frame": cand.anchor_index,
        "break_frame": cand.break_index,
        "at_file_start": cand.at_file_start,
        "at_file_end": cand.at_file_end,
        "end_duration_estimated": cand.end_duration_estimated,
        "cut_by_ignore_window": cand.ignore_split,
        "anchor_to_break_mad": (
            round(cand.anchor_to_break_mad, 3)
            if cand.anchor_to_break_mad is not None else None
        ),
        "max_change_location": loc,
        "contact_sheet": cand.contact_sheet,
    }


def write_json_report(results: list[ScanResult], cfg: ScanConfig,
                      out_path: str) -> None:
    payload = {
        "tool": "freeze_check",
        "parameters": {
            "tolerance": cfg.tolerance,
            "min_duration": cfg.min_duration,
            "analysis_width": cfg.analysis_width,
            "region": cfg.region,
            "region_normalized": cfg.region_is_normalized,
            "ignore_windows": [asdict(w) for w in cfg.ignore_windows],
        },
        "summary": _summary(results),
        "videos": [result_to_dict(r) for r in results],
    }
    with open(out_path, "w", encoding="utf-8") as fh:
        json.dump(payload, fh, ensure_ascii=False, indent=2)


def _summary(results: list[ScanResult]) -> dict:
    failed = [r for r in results if r.error]
    total_cands = sum(len(r.candidates) for r in results)
    return {
        "total_videos": len(results),
        "failed_videos": len(failed),
        "total_candidates": total_cands,
        "vfr_videos": sum(1 for r in results if r.is_vfr),
    }
