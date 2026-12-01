"""CSV/JSON reporting: one track per row plus a per-cue detail table."""

from __future__ import annotations

import csv
import json
from pathlib import Path

from .models import PlannedTask
from .sheet import Config
from .timecode import frames_to_timecode


def _plan_row(config: Config, plan: PlannedTask, result: dict | None) -> dict:
    sr = config.sample_rate
    source_parts = [p for p in plan.parts if p.kind == "source"]
    silence_parts = [p for p in plan.parts if p.kind == "silence"]
    if source_parts:
        src_start = min(p.source_start_frame for p in source_parts)
        src_end = max(p.source_end_frame for p in source_parts)
        src_start_tc = frames_to_timecode(src_start, sr)
        src_end_tc = frames_to_timecode(src_end, sr)
    else:
        src_start = src_end = 0
        src_start_tc = src_end_tc = ""
    pad_frames = sum(p.local_end_frame - p.local_start_frame for p in silence_parts)
    return {
        "task_id": plan.task.id,
        "status": (result or {}).get("status", "pending"),
        "output_wav": (result or {}).get("wav", ""),
        "duration_s": round(plan.output_frame_count / sr, 6),
        "frames": plan.output_frame_count,
        "global_start_frame": plan.global_start_frame,
        "global_start_tc": frames_to_timecode(plan.global_start_frame, sr),
        "source_start_frame": src_start,
        "source_end_frame": src_end,
        "source_start_tc": src_start_tc,
        "source_end_tc": src_end_tc,
        "silence_frames": pad_frames,
        "cue_count": len(plan.cues),
        "warnings": " | ".join(plan.warnings),
        "errors": " | ".join(plan.errors),
        "sha256": (result or {}).get("sha256", ""),
    }


def write_tracks_csv(config: Config, plans: list[PlannedTask], results: dict) -> Path:
    path = config.output_dir / "tracks.csv"
    rows = [_plan_row(config, plan, results.get(plan.task.id)) for plan in plans]
    fieldnames = list(rows[0].keys()) if rows else []
    with path.open("w", encoding="utf-8", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=fieldnames)
        writer.writeheader()
        writer.writerows(rows)
    return path


def write_cues_csv(config: Config, plans: list[PlannedTask]) -> Path:
    path = config.output_dir / "cues.csv"
    sr = config.sample_rate
    fieldnames = [
        "task_id",
        "cue_id",
        "local_frame",
        "local_time_tc",
        "global_frame",
        "global_time_tc",
        "frequency_hz",
        "duration_frames",
        "gain_db",
        "channels",
        "inside_source",
        "warnings",
    ]
    with path.open("w", encoding="utf-8", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=fieldnames)
        writer.writeheader()
        for plan in plans:
            for cue in plan.cues:
                writer.writerow(
                    {
                        "task_id": plan.task.id,
                        "cue_id": cue.id,
                        "local_frame": cue.local_frame,
                        "local_time_tc": frames_to_timecode(cue.local_frame, sr),
                        "global_frame": cue.global_frame,
                        "global_time_tc": frames_to_timecode(cue.global_frame, sr),
                        "frequency_hz": cue.frequency,
                        "duration_frames": cue.duration_frames,
                        "gain_db": cue.gain_db,
                        "channels": cue.channels,
                        "inside_source": cue.inside_source,
                        "warnings": " | ".join(cue.warnings),
                    }
                )
    return path


def plan_to_json(config: Config, plan: PlannedTask) -> dict:
    sr = config.sample_rate
    return {
        "task_id": plan.task.id,
        "output_frame_count": plan.output_frame_count,
        "global_start_frame": plan.global_start_frame,
        "global_start_tc": frames_to_timecode(plan.global_start_frame, sr),
        "parts": [part.to_dict(sr) for part in plan.parts],
        "cues": [cue.to_dict(sr) for cue in plan.cues],
        "warnings": plan.warnings,
        "errors": plan.errors,
    }


def write_plan_json(config: Config, plans: list[PlannedTask]) -> Path:
    path = config.output_dir / "plan.json"
    payload = {
        "source": str(config.source),
        "sample_rate": config.sample_rate,
        "channels": config.channels,
        "bit_depth": config.bit_depth,
        "edge_mode": config.edge_mode,
        "conflict_mode": config.conflict_mode,
        "tasks": [plan_to_json(config, plan) for plan in plans],
    }
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    return path
