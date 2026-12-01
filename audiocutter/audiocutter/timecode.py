"""Timecode and sample-frame conversions.

All internal planning works in integer sample frames. Time values in cue
sheets may be written as plain seconds (``12.5``) or as timecodes
(``HH:MM:SS.mmm`` / ``MM:SS.mmm``).
"""

from __future__ import annotations


def parse_time(value: str | int | float) -> float:
    """Parse a seconds number or ``HH:MM:SS[.mmm]`` timecode into seconds."""
    if isinstance(value, (int, float)):
        return float(value)
    text = str(value).strip()
    if not text:
        raise ValueError("empty time value")
    if ":" not in text:
        return float(text)
    parts = text.split(":")
    if len(parts) > 3:
        raise ValueError(f"invalid timecode: {value!r}")
    seconds = 0.0
    for part in parts:
        seconds = seconds * 60 + float(part)
    return seconds


def seconds_to_timecode(seconds: float) -> str:
    """Format seconds as ``HH:MM:SS.mmm`` (millisecond precision)."""
    if seconds < 0:
        return "-" + seconds_to_timecode(-seconds)
    total_ms = int(round(seconds * 1000))
    hours, rem = divmod(total_ms, 3_600_000)
    minutes, rem = divmod(rem, 60_000)
    secs, ms = divmod(rem, 1000)
    return f"{hours:02d}:{minutes:02d}:{secs:02d}.{ms:03d}"


def frames_to_seconds(frame: int, sample_rate: int) -> float:
    return frame / sample_rate


def frames_to_timecode(frame: int, sample_rate: int) -> str:
    return seconds_to_timecode(frames_to_seconds(frame, sample_rate))


def time_to_frame(time_seconds: float, sample_rate: int) -> int:
    """Round half away from zero so deterministic halves never surprise."""
    exact = time_seconds * sample_rate
    if exact >= 0:
        return int(exact + 0.5)
    return -int(-exact + 0.5)
