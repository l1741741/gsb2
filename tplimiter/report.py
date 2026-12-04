"""Machine-readable report construction."""

from __future__ import annotations

import json
from typing import Sequence

from .config import GroupConfig, LimiterConfig
from .dsp import linear_to_db
from .meter import MeterSet
from .wavio import WavInfo

TOOL_NAME = "tplimiter"
TOOL_VERSION = "1.0.0"


def _describe_wav(info: WavInfo) -> dict:
    return {
        "path": info.path,
        "sample_rate": info.sample_rate,
        "channels": info.channels,
        "bit_depth": info.bits,
        "frames": info.total_frames,
        "duration_seconds": round(info.duration_seconds, 6),
    }


def _group_members(group: GroupConfig, labels: Sequence[str]) -> list[dict]:
    return [
        {"index": ch, "label": labels[ch]} for ch in group.channels
    ]


def build_report(
    *,
    mode: str,
    config: LimiterConfig,
    info: WavInfo,
    groups: Sequence[GroupConfig],
    labels: Sequence[str],
    measured: MeterSet,
    output_info: WavInfo | None = None,
    output_measured: MeterSet | None = None,
    group_min_gain: Sequence[float] | None = None,
    block_frames: int | None = None,
    input_path: str | None = None,
    output_path: str | None = None,
) -> dict:
    limit_linear = 10.0 ** (config.limit_db / 20.0)
    channel_entries = []
    for ch in range(info.channels):
        entry = measured.channel_accs[ch].summary()
        entry["channel"] = ch
        entry["label"] = labels[ch]
        entry["intervals"] = [
            i.to_dict(info.sample_rate) for i in measured.channel_accs[ch].intervals
        ]
        channel_entries.append(entry)

    over_groups: list[str] = []
    group_entries = []
    for gi, group in enumerate(groups):
        acc = measured.group_accs[gi]
        entry = acc.summary()
        entry["name"] = group.name
        entry["configured"] = group.configured
        entry["members"] = _group_members(group, labels)
        entry["max_attenuation_db"] = (
            round(-linear_to_db(group_min_gain[gi]), 4)
            if group_min_gain is not None
            else None
        )
        entry["intervals"] = [
            i.to_dict(info.sample_rate) for i in acc.intervals
        ]
        group_entries.append(entry)
        if entry["true_peak_exceeded"]:
            over_groups.append(entry["name"])

    report = {
        "tool": TOOL_NAME,
        "version": TOOL_VERSION,
        "mode": mode,
        "input": {**_describe_wav(info), "input_path": input_path or info.path},
        "settings": {
            "limit_db": config.limit_db,
            "limit_linear": round(limit_linear, 8),
            "oversample": config.oversample,
            "kernel_half_width": config.half_width,
            "lookahead_ms": config.lookahead_ms,
            "release_ms": config.release_ms,
            "guard_db": config.guard_db,
            "merge_gap_ms": config.merge_gap_ms,
            "block_frames": block_frames,
        },
        "channel_groups": group_entries,
        "channels": channel_entries,
        "summary": {
            "sample_peak_dbfs": round(
                max((c["max_sample_peak_dbfs"] for c in channel_entries), default=-200.0),
                4,
            ),
            "true_peak_dbtp": round(
                max((c["max_true_peak_dbtp"] for c in channel_entries), default=-200.0),
                4,
            ),
            "intersample_only": any(
                c["intersample_only_exceeded"] for c in channel_entries
            ),
            "groups_over_limit": over_groups,
        },
        "output": None,
        "verification": {"checked": False},
    }

    if output_info is not None:
        report["output"] = {
            **_describe_wav(output_info),
            "output_path": output_path or output_info.path,
        }

    if output_measured is not None:
        out_channels = []
        for ch in range(output_measured.channel_count):
            entry = output_measured.channel_accs[ch].summary()
            entry["channel"] = ch
            entry["label"] = labels[ch]
            entry["intervals"] = [
                i.to_dict(output_measured.sample_rate)
                for i in output_measured.channel_accs[ch].intervals
            ]
            out_channels.append(entry)
        out_groups = []
        for gi, group in enumerate(groups):
            acc = output_measured.group_accs[gi]
            entry = acc.summary()
            entry["name"] = group.name
            entry["configured"] = group.configured
            entry["members"] = _group_members(group, labels)
            entry["intervals"] = [
                i.to_dict(output_measured.sample_rate) for i in acc.intervals
            ]
            out_groups.append(entry)
        exceeded_groups = [
            g["name"] for g in out_groups if g["true_peak_exceeded"]
        ]
        max_tp = max(
            (g["max_true_peak_dbtp"] for g in out_groups), default=-200.0
        )
        report["verification"] = {
            "checked": True,
            "limit_db": config.limit_db,
            "max_true_peak_dbtp": round(max_tp, 4),
            "passed": not exceeded_groups,
            "groups_over_limit": exceeded_groups,
            "channels": out_channels,
            "channel_groups": out_groups,
        }

    return report


def write_report(report: dict, path: str) -> None:
    with open(path, "w", encoding="utf-8") as handle:
        json.dump(report, handle, ensure_ascii=False, indent=2, sort_keys=False)
        handle.write("\n")


def format_console_summary(report: dict, stream) -> None:
    """Human-readable summary printed to stdout/stderr."""

    def emit(text: str = "") -> None:
        stream.write(text + "\n")

    summary = report["summary"]
    emit(
        "input: %s  %d Hz  %d ch  %d-bit  %d frames (%.3f s)"
        % (
            report["input"]["input_path"],
            report["input"]["sample_rate"],
            report["input"]["channels"],
            report["input"]["bit_depth"],
            report["input"]["frames"],
            report["input"]["duration_seconds"],
        )
    )
    emit(
        "limit %.2f dBFS | oversample x%d | lookahead %.1f ms | release %.1f ms | guard %.2f dB"
        % (
            report["settings"]["limit_db"],
            report["settings"]["oversample"],
            report["settings"]["lookahead_ms"],
            report["settings"]["release_ms"],
            report["settings"]["guard_db"],
        )
    )
    emit(
        "input max sample peak %.2f dBFS, max true peak %.2f dBTP"
        % (summary["sample_peak_dbfs"], summary["true_peak_dbtp"])
    )

    for group in report["channel_groups"]:
        labels = ", ".join(
            "%d:%s" % (m["index"], m["label"]) for m in group["members"]
        )
        emit(
            "group %-12s [%s] true peak %.2f dBTP%s%s"
            % (
                group["name"],
                labels,
                group["max_true_peak_dbtp"],
                "  <-- OVER LIMIT" if group["true_peak_exceeded"] else "",
                "  (sample peaks fine: intersample overshoot)"
                if group["intersample_only_exceeded"]
                else "",
            )
        )
        if report["mode"] == "limit" and group["max_attenuation_db"] is not None:
            emit("    max attenuation %.2f dB" % group["max_attenuation_db"])
        if group["intervals"]:
            for interval in group["intervals"][:10]:
                emit(
                    "    over %.3f-%.3f s (%s, peak %.2f dBTP)"
                    % (
                        interval["start_seconds"],
                        interval["end_seconds"],
                        interval["kind"],
                        interval["peak_dbtp"],
                    )
                )
            if len(group["intervals"]) > 10:
                emit("    ... %d more intervals in the report" % (len(group["intervals"]) - 10))

    verification = report.get("verification") or {}
    if verification.get("checked"):
        emit(
            "output verification: max true peak %.2f dBTP -> %s"
            % (
                verification["max_true_peak_dbtp"],
                "PASS (within limit)"
                if verification["passed"]
                else "FAIL (still over limit: %s)"
                % ", ".join(verification["groups_over_limit"]),
            )
        )
