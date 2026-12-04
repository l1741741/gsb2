"""输出产物：问题区域图、位掩码图、逐张统计 CSV、运行清单 JSON。"""

from __future__ import annotations

import csv
import hashlib
import json
from datetime import datetime
from pathlib import Path

import numpy as np

from . import __version__
from .flags import colorize_mask, count_reasons
from .pngcodec import png_info, write_gray_png, write_rgb_png


def sha256_file(path: Path, chunk: int = 1 << 20) -> str:
    h = hashlib.sha256()
    with Path(path).open("rb") as fh:
        while True:
            block = fh.read(chunk)
            if not block:
                break
            h.update(block)
    return h.hexdigest()


def file_record(path: Path) -> dict:
    """记录原件的尺寸/位深/哈希，用于清单中的校准图与原件对应关系。"""
    p = Path(path)
    rec: dict = {
        "path": str(p),
        "resolved_path": str(p.resolve()),
        "bytes": p.stat().st_size if p.exists() else None,
        "sha256": sha256_file(p) if p.is_file() else None,
    }
    try:
        rec.update(png_info(p))
    except Exception:  # 非 PNG 时保留基础记录，尺寸检查阶段会报错
        pass
    return rec


def stem_of(path: Path) -> str:
    """取文件名去掉所有 .png 后缀（如 ``neg.01.png`` → ``neg.01``）。"""
    name = Path(path).name
    lower = name.lower()
    if lower.endswith(".png"):
        name = name[:-4]
    return name


def unique_name(used: set[str], filename: str) -> str:
    """在输出目录内为同名产物去重（不同目录的同名底片不会互相覆盖）。"""
    if filename not in used:
        used.add(filename)
        return filename
    p = Path(filename)
    stem, suffix = p.stem, p.suffix
    i = 2
    while f"{stem}_{i}{suffix}" in used:
        i += 1
    name = f"{stem}_{i}{suffix}"
    used.add(name)
    return name


def write_problem_maps(out_dir: Path, color_name: str, mask_name: str,
                       mask: np.ndarray) -> tuple[Path, Path]:
    """写问题区域 RGB 图与位掩码图到指定文件名。

    ``<stem>_problems.png``（RGB 配色图）与 ``<stem>_mask.png``（位掩码）
    都与输入底片同 HxW，像素坐标一一对应。文件名由调用方统一规划，
    以保证防覆盖校验覆盖的就是实际写入路径。
    """
    color_path = out_dir / color_name
    mask_path = out_dir / mask_name
    write_rgb_png(color_path, colorize_mask(mask))
    write_gray_png(mask_path, mask.astype(np.uint8))
    return color_path, mask_path


CSV_COLUMNS = [
    "index", "source", "group", "bit_depth", "width", "height",
    "orientation", "problem_policy",
    "corrected_file", "problem_map_file", "mask_file", "preview_file",
    "problem_total", "problem_fraction",
    "low_flat_signal", "dark_saturated", "light_saturated",
    "calibration_edge_missing", "low_frame_support", "negative_clipped",
    "input_mean", "input_std", "input_min", "input_max",
    "output_mean", "output_std", "output_min", "output_max",
    "block_cv_input", "block_cv_corrected_negative",
    "points_source", "black_point_norm", "white_point_norm",
]


def write_stats_csv(path: Path, records: list[dict]) -> None:
    with path.open("w", encoding="utf-8-sig", newline="") as fh:
        writer = csv.DictWriter(fh, fieldnames=CSV_COLUMNS)
        writer.writeheader()
        for rec in records:
            counts = rec["mask_counts"]
            si = rec["stats"]["input"]
            so = rec["stats"]["final_output"]
            pts = rec.get("points")
            row = {
                "index": rec["index"],
                "source": rec["source"],
                "group": rec["group"],
                "bit_depth": si["bit_depth"],
                "width": si["width"],
                "height": si["height"],
                "orientation": "positive" if rec["inverted"] else "negative",
                "problem_policy": rec["policy"],
                "corrected_file": rec["outputs"]["corrected"],
                "problem_map_file": rec["outputs"]["problem_map"],
                "mask_file": rec["outputs"]["mask"],
                "preview_file": rec["outputs"].get("preview") or "",
                "problem_total": counts["problem_total"],
                "problem_fraction": round(
                    counts["problem_total"] / max(1, counts["total_pixels"]), 6
                ),
                **{k: counts.get(k, 0) for k in (
                    "low_flat_signal", "dark_saturated", "light_saturated",
                    "calibration_edge_missing", "low_frame_support",
                    "negative_clipped")},
                "input_mean": si["mean"], "input_std": si["std"],
                "input_min": si["min"], "input_max": si["max"],
                "output_mean": so["mean"], "output_std": so["std"],
                "output_min": so["min"], "output_max": so["max"],
                "block_cv_input": rec["stats"]["block_cv_input"],
                "block_cv_corrected_negative":
                    rec["stats"]["block_cv_corrected_negative"],
                "points_source": pts["source"] if pts else "not_inverted",
                "black_point_norm": pts["black_point_norm"] if pts else "",
                "white_point_norm": pts["white_point_norm"] if pts else "",
            }
            writer.writerow(row)


def write_run_manifest(path: Path, report: dict) -> None:
    path.write_text(
        json.dumps(report, ensure_ascii=False, indent=2, default=str),
        encoding="utf-8",
    )


def now_iso() -> str:
    return datetime.now().isoformat(timespec="seconds")


def mask_summary(mask: np.ndarray) -> dict:
    return count_reasons(mask)
