"""Per-frame weight tables (CSV) and machine-readable run reports (JSON)."""

from __future__ import annotations

import csv
import json
from fractions import Fraction
from pathlib import Path
from typing import Any, Sequence

from .timebase import SamplePlan


def sec(value: Fraction) -> str:
    """Human/ spreadsheet-friendly decimal seconds (12 digits after point)."""
    return f"{float(value):.12f}"


def exact(value: Fraction) -> str:
    return str(value)


FRAMES_CSV_COLUMNS = [
    "out_frame",
    "out_file",
    "sample_time_sec",
    "shutter_sec",
    "anchor",
    "shot_id",
    "shot_start_sec",
    "shot_end_sec",
    "window_start_sec",
    "window_end_sec",
    "clipped_start_sec",
    "clipped_end_sec",
    "covered_sec",
    "point_sample",
    "contribution_count",
    "weight_sum",
]

WEIGHTS_CSV_COLUMNS = [
    "out_frame",
    "out_file",
    "sample_time_sec",
    "shot_id",
    "point_sample",
    "src_frame",
    "src_file",
    "src_start_sec",
    "src_end_sec",
    "use_start_sec",
    "use_end_sec",
    "use_seconds",
    "weight_exact",
    "weight",
]


def output_filename(prefix: str, out_index: int) -> str:
    return f"{prefix}{out_index + 1:04d}.png"


def write_frames_csv(
    path: str | Path, plans: Sequence[SamplePlan], prefix: str = "frame_"
) -> Path:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", newline="", encoding="utf-8") as handle:
        writer = csv.writer(handle)
        writer.writerow(FRAMES_CSV_COLUMNS)
        for plan in plans:
            writer.writerow(
                [
                    plan.out_index,
                    output_filename(prefix, plan.out_index),
                    sec(plan.sample_time),
                    sec(plan.shutter),
                    plan.anchor,
                    plan.shot.id,
                    sec(plan.shot.start),
                    sec(plan.shot.end),
                    sec(plan.window_start),
                    sec(plan.window_end),
                    sec(plan.clipped_start),
                    sec(plan.clipped_end),
                    sec(plan.covered_seconds),
                    int(plan.point_sample),
                    len(plan.contributions),
                    exact(plan.weight_sum()),
                ]
            )
    return path


def write_weights_csv(
    path: str | Path,
    plans: Sequence[SamplePlan],
    source_files: Sequence[Path] | None = None,
    prefix: str = "frame_",
) -> Path:
    """Long-format table: one row per (output frame, contributing input frame)."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", newline="", encoding="utf-8") as handle:
        writer = csv.writer(handle)
        writer.writerow(WEIGHTS_CSV_COLUMNS)
        for plan in plans:
            out_file = output_filename(prefix, plan.out_index)
            for contribution in plan.contributions:
                src_file = ""
                if source_files is not None and contribution.frame_index < len(
                    source_files
                ):
                    src_file = Path(source_files[contribution.frame_index]).name
                writer.writerow(
                    [
                        plan.out_index,
                        out_file,
                        sec(plan.sample_time),
                        plan.shot.id,
                        int(plan.point_sample),
                        contribution.frame_index,
                        src_file,
                        sec(contribution.src_start),
                        sec(contribution.src_end),
                        sec(contribution.use_start),
                        sec(contribution.use_end),
                        sec(contribution.use_seconds),
                        exact(contribution.weight),
                        f"{contribution.weight_float:.10f}",
                    ]
                )
    return path


def _plan_to_json(plan: SamplePlan, prefix: str) -> dict[str, Any]:
    return {
        "out_frame": plan.out_index,
        "out_file": output_filename(prefix, plan.out_index),
        "sample_time": exact(plan.sample_time),
        "shutter": exact(plan.shutter),
        "anchor": plan.anchor,
        "point_sample": plan.point_sample,
        "shot": {
            "id": plan.shot.id,
            "start": exact(plan.shot.start),
            "end": exact(plan.shot.end),
        },
        "requested_window": [
            exact(plan.window_start),
            exact(plan.window_end),
        ],
        "clipped_window": [
            exact(plan.clipped_start),
            exact(plan.clipped_end),
        ],
        "covered_seconds": exact(plan.covered_seconds),
        "contributions": [
            {
                "src_frame": c.frame_index,
                "src_interval": [exact(c.src_start), exact(c.src_end)],
                "use_interval": [exact(c.use_start), exact(c.use_end)],
                "use_seconds": exact(c.use_seconds),
                "weight": exact(c.weight),
            }
            for c in plan.contributions
        ],
    }


def write_report_json(
    path: str | Path,
    config: dict[str, Any],
    plans: Sequence[SamplePlan],
    prefix: str = "frame_",
) -> Path:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    report = {
        "tool": "shutter_export",
        "version": "1.0.0",
        "config": config,
        "frame_count_per_output": len(plans),
        "frames": [_plan_to_json(plan, prefix) for plan in plans],
    }
    with path.open("w", encoding="utf-8") as handle:
        json.dump(report, handle, ensure_ascii=False, indent=2)
        handle.write("\n")
    return path
