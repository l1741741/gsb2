"""Human-readable and machine-readable delivery reports."""

from __future__ import annotations

import json
from typing import Any

from .planner import Plan
from .render import RenderResult
from .timecode import format_timecode
from .verify import VerificationReport


def _seconds_text(samples: int, sample_rate: int) -> str:
    return f"{samples / sample_rate:.6f}s"


def build_source_table(plan: Plan, render_result: RenderResult | None) -> list[dict[str, Any]]:
    """One row per (clip, output track) with its chosen source and geometry."""
    rows: list[dict[str, Any]] = []
    manifest = plan.manifest
    for index, clip_plan in enumerate(plan.clips):
        for track in manifest.tracks:
            resolution = plan.resolution_for(track.key)[index]
            rows.append({
                "clip": clip_plan.clip_id,
                "clip_path": clip_plan.path,
                "track": track.key,
                "language": track.tag,
                "purpose": track.purpose,
                "source_stream": resolution.stream_index,
                "source_language": (resolution.source_language.raw
                                    if resolution.source_language else None),
                "source_title": resolution.source_title,
                "origin": resolution.origin,
                "missing": resolution.missing,
                "missing_policy": resolution.missing_policy,
                "offset_samples": resolution.offset_samples,
                "delay_samples": resolution.delay_samples,
                "trim_samples": resolution.trim_samples,
                "start_frame": clip_plan.start_frame,
                "end_frame": clip_plan.end_frame,
                "start_seconds": _seconds_text(clip_plan.start_sample,
                                               plan.sample_rate),
                "end_seconds": _seconds_text(clip_plan.end_sample,
                                             plan.sample_rate),
                "length_samples": resolution.length_samples,
                "note": resolution.note,
            })
    return rows


def build_report(plan: Plan, render_result: RenderResult | None,
                 verification: VerificationReport | None) -> dict[str, Any]:
    from fractions import Fraction

    manifest = plan.manifest
    missing = [
        {
            "clip": resolution.clip_id,
            "track": resolution.track_key,
            "language": resolution.language_tag,
            "policy": resolution.missing_policy,
            "note": resolution.note,
        }
        for resolution in plan.missing_segments()
    ]
    track_choice = [
        {
            "track": track.key,
            "language": track.tag,
            "title": track.title,
            "purpose": track.purpose,
            "default": track.is_default,
            "missing": track.missing_policy,
        }
        for track in manifest.tracks
    ]
    duration = Fraction(plan.total_samples, plan.sample_rate)
    return {
        "manifest": manifest.path,
        "output": render_result.output_path if render_result else None,
        "container": manifest.output_container,
        "video": {
            "width": manifest.video.width,
            "height": manifest.video.height,
            "fps": f"{manifest.video.fps.numerator}/{manifest.video.fps.denominator}",
        },
        "audio": {
            "codec": manifest.audio.codec,
            "sample_rate": manifest.audio.sample_rate,
            "channels": manifest.audio.channels,
        },
        "track_choice": track_choice,
        "timeline": {
            "total_frames": plan.total_frames,
            "total_samples": plan.total_samples,
            "duration_seconds": float(duration),
            "duration_timecode": format_timecode(duration),
        },
        "missing_tracks": missing,
        "decisions": plan.decisions,
        "warnings": plan.warnings,
        "source_table": build_source_table(plan, render_result),
        "verification": verification.as_dict() if verification else None,
    }


def write_report(report: dict[str, Any], path: str) -> None:
    with open(path, "w", encoding="utf-8") as handle:
        json.dump(report, handle, ensure_ascii=False, indent=2, sort_keys=False)
        handle.write("\n")


def render_text_summary(report: dict[str, Any]) -> str:
    """A compact console summary suitable for delivery logs."""
    lines: list[str] = []
    lines.append(f"manifest : {report['manifest']}")
    lines.append(f"output   : {report['output']}")
    timeline = report["timeline"]
    lines.append(
        "timeline : {frames} frames / {samples} samples / {dur:.6f}s".format(
            frames=timeline["total_frames"],
            samples=timeline["total_samples"],
            dur=timeline["duration_seconds"],
        )
    )
    lines.append("tracks   :")
    for track in report["track_choice"]:
        role = "default" if track["default"] else "optional"
        lines.append(
            f"  - {track['track']:12s} {track['language']:4s} {role:8s} "
            f"purpose={track['purpose']!r} "
            f"title={track['title']!r}"
        )
    if report["missing_tracks"]:
        lines.append("missing  :")
        for item in report["missing_tracks"]:
            lines.append(
                f"  - {item['clip']} / {item['track']}: {item['policy']} "
                f"({item['note']})"
            )
    else:
        lines.append("missing  : none")
    if report["warnings"]:
        lines.append("warnings :")
        for warning in report["warnings"]:
            lines.append(f"  - {warning}")
    verification = report.get("verification")
    if verification is not None:
        failed = [check for check in verification["checks"] if not check["ok"]]
        status = "PASS" if verification["ok"] else "FAIL"
        lines.append(f"verify   : {status} ({len(verification['checks'])} checks, "
                     f"{len(failed)} failed)")
        for check in failed:
            lines.append(f"  ! {check['check']}: {check['detail']}")
    return "\n".join(lines)


def write_csv_source_table(rows: list[dict[str, Any]], path: str) -> None:
    import csv

    if not rows:
        with open(path, "w", encoding="utf-8", newline="") as handle:
            handle.write("")
        return
    fieldnames = list(rows[0].keys())
    with open(path, "w", encoding="utf-8", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=fieldnames)
        writer.writeheader()
        for row in rows:
            writer.writerow({key: ("" if row[key] is None else row[key])
                             for key in fieldnames})
