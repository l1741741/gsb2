"""Human-readable and machine-readable reports for a rendered crossover."""

from __future__ import annotations

import json
import math
from dataclasses import asdict
from pathlib import Path

from .render import RenderResult
from .response import ResponsePoint, ResponseTable, analyze, default_analysis_frequencies


def response_points(result: RenderResult) -> ResponseTable:
    s = result.settings
    freqs = default_analysis_frequencies(s.frequency, s.sample_rate)
    return analyze(
        result.crossover,
        freqs,
        low_gain=result.low.gain,
        high_gain=result.high.gain,
        low_polarity=result.low.polarity,
        high_polarity=result.high.polarity,
        low_delay_ms=result.low.delay_ms,
        high_delay_ms=result.high.delay_ms,
    )


def _db(value: float) -> str:
    if value == float("-inf"):
        return "-inf dB"
    return f"{value:+.2f} dB"


def _num(value: float, digits: int = 1) -> str:
    if not math.isfinite(value):
        return "  -inf"
    return f"{value:.{digits}f}"


def write_response_csv(path: Path, table: ResponseTable) -> None:
    lines = [
        "frequency_hz,low_db,high_db,sum_db,low_phase_deg,high_phase_deg,sum_phase_deg,"
        "sum_with_high_flipped_db,sum_with_high_flipped_phase_deg"
    ]
    for p in table.points:
        lines.append(
            ",".join(
                [
                    f"{p.frequency:.6g}",
                    _num(p.low_db, 2), _num(p.high_db, 2), _num(p.sum_db, 2),
                    _num(p.low_phase_deg), _num(p.high_phase_deg), _num(p.sum_phase_deg),
                    _num(p.sum_inverted_db, 2), _num(p.sum_inverted_phase_deg),
                ]
            )
        )
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")


def _pick(table: ResponseTable, target: float) -> ResponsePoint | None:
    for p in table.points:
        if abs(p.frequency - target) / target < 0.02:
            return p
    return None


def _gain_text(gain: float) -> str:
    if gain <= 0.0:
        return "-inf dB"
    return f"{20 * math.log10(gain):+.3f} dB"


def summary_lines(table: ResponseTable, result: RenderResult) -> list[str]:
    s = result.settings
    cross = s.frequency
    keys = [cross * 0.5, cross / math.sqrt(2.0), cross, cross * math.sqrt(2.0), cross * 2.0]
    chosen: list = []
    for key in keys:
        p = _pick(table, key)
        if p is not None and p not in chosen:
            chosen.append(p)
    if not chosen:
        # No grid point matched the requested fractions (unusual rate): show
        # every point around the crossover instead.
        chosen = [p for p in table.points if abs(p.frequency - cross) <= cross]
    lines = [
        f"Crossover: {cross:g} Hz, LR{2 if s.order_db_per_oct == 12 else 4} "
        f"({s.order_db_per_oct} dB/oct), fs {s.sample_rate} Hz",
        f"Low : gain {_gain_text(result.low.gain)}, "
        f"polarity {'normal' if result.low.polarity == 1 else 'inverted'}, "
        f"delay {result.low.delay_ms:g} ms",
        f"High: gain {_gain_text(result.high.gain)}, "
        f"polarity {'normal' if result.high.polarity == 1 else 'inverted'}, "
        f"delay {result.high.delay_ms:g} ms",
        f"Timeline: {result.frame_count} frames ({result.duration:.4f} s), tail {s.tail_ms:g} ms",
        "",
        "Around the crossover (complex sum; phase in degrees):",
        "  frequency    low       high      sum     sum(flip)  phases low/high/sum",
    ]
    for p in sorted(chosen, key=lambda q: q.frequency):
        lines.append(
            f"  {p.frequency:9.1f}  {_db(p.low_db):>9} {_db(p.high_db):>9} {_db(p.sum_db):>9} "
            f"{_db(p.sum_inverted_db):>10}  {_num(p.low_phase_deg):>6}/{_num(p.high_phase_deg):>6}/"
            f"{_num(p.sum_phase_deg):>6}"
        )
    lines.append("  (sum(flip) = the same branches with the high polarity reversed)")
    near = [p for p in table.points if cross * 0.5 <= p.frequency <= cross * 2.0]
    if near:
        lowest = min(near, key=lambda p: p.sum_db)
        lines.append("")
        if lowest.sum_db < min(p.low_db for p in near) - 6.0:
            lines.append(
                f"Sum dips to {lowest.sum_db:+.1f} dB near {lowest.frequency:.1f} Hz while both "
                "branches stay above it: phase cancellation, not a level trim. Try the flip "
                "column's polarity, then re-check branch delay."
            )
        elif abs(s.low_gain - s.high_gain) > 1e-9 or s.low_delay_ms != s.high_delay_ms:
            lines.append(
                "Near the crossover the sum also follows a deliberate gain or delay "
                "difference between the branches; compare with the un-trimmed run when "
                "judging a crossover dip."
            )
        else:
            lines.append(
                "The summed level tracks the branch levels near the crossover (no deep "
                "cancellation notch), so a level change there is a gain trim rather than "
                "phase cancellation."
            )
    return lines


def write_summary(path: Path, table: ResponseTable, result: RenderResult, extra: dict) -> None:
    lines = summary_lines(table, result)
    if extra:
        lines.append("")
        for key, value in extra.items():
            if isinstance(value, (str, int, float)):
                lines.append(f"{key}: {value}")
            elif value is not None:
                lines.append(f"{key}: {json.dumps(value, ensure_ascii=False)}")
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")


def write_json(path: Path, table: ResponseTable, result: RenderResult, extra: dict) -> None:
    s = result.settings
    payload = {
        "settings": {
            "sample_rate": s.sample_rate,
            "frequency_hz": s.frequency,
            "order_db_per_oct": s.order_db_per_oct,
            "tail_ms": s.tail_ms,
            "low_gain_db": 20 * math.log10(s.low_gain) if s.low_gain > 0 else None,
            "high_gain_db": 20 * math.log10(s.high_gain) if s.high_gain > 0 else None,
            "low_polarity": s.low_polarity,
            "high_polarity": s.high_polarity,
            "low_delay_ms": s.low_delay_ms,
            "high_delay_ms": s.high_delay_ms,
        },
        "timeline": {"frames": result.frame_count, "seconds": result.duration},
        "response": [asdict(p) for p in table.points],
        "extra": extra,
    }
    path.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
