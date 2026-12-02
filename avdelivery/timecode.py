"""Exact rational time arithmetic.

All timeline arithmetic uses :class:`fractions.Fraction` so that frame and
sample boundaries never acquire binary floating-point drift.  Conversion from
wall-clock seconds to samples always rounds half up at the *cumulative*
boundary, never by summing rounded per-segment durations.
"""

from __future__ import annotations

import re
from decimal import Decimal
from fractions import Fraction

_RATE_RE = re.compile(r"^\s*(\d+)\s*(?:/\s*(\d+))?\s*$")


def parse_rate(value: object, *, field: str = "rate") -> Fraction:
    """Parse ``"30000/1001"``, ``"25"``, ``25`` or ``Fraction`` into a rate."""
    if isinstance(value, Fraction):
        rate = value
    elif isinstance(value, bool):
        raise ValueError(f"{field} must be a number, got a boolean")
    elif isinstance(value, int):
        rate = Fraction(value, 1)
    elif isinstance(value, Decimal):
        rate = Fraction(value)
    elif isinstance(value, float):
        rate = Fraction(Decimal(str(value)))
    elif isinstance(value, str):
        match = _RATE_RE.match(value)
        if not match:
            raise ValueError(
                f"{field} must look like '30000/1001' or '48000', got {value!r}"
            )
        num = int(match.group(1))
        den = int(match.group(2) or 1)
        if den == 0:
            raise ValueError(f"{field} has a zero denominator: {value!r}")
        rate = Fraction(num, den)
    else:
        raise ValueError(f"{field} has unsupported type {type(value).__name__}")

    if rate <= 0:
        raise ValueError(f"{field} must be positive, got {rate}")
    return rate


def parse_seconds(value: object, *, field: str = "seconds") -> Fraction:
    """Parse a JSON number or numeric string into exact seconds."""
    if isinstance(value, Fraction):
        return value
    if isinstance(value, bool):
        raise ValueError(f"{field} must be a number, got a boolean")
    if isinstance(value, int):
        return Fraction(value, 1)
    if isinstance(value, (Decimal, float, str)):
        try:
            return Fraction(Decimal(str(value)))
        except Exception as exc:  # noqa: BLE001 - normalise to a clear error
            raise ValueError(f"{field} is not a valid number: {value!r}") from exc
    raise ValueError(f"{field} has unsupported type {type(value).__name__}")


def round_half_up(value: Fraction) -> int:
    """Round a non-negative rational to the nearest integer, halves upward."""
    if value < 0:
        # Mirror the rule for negatives; callers should normally guard first.
        return -round_half_up(-value)
    return (2 * value.numerator + value.denominator) // (2 * value.denominator)


def frames_to_samples(frames: int, sample_rate: int, fps: Fraction) -> int:
    """Sample offset of a *cumulative* frame boundary.

    ``frames`` is a frame index counted from the start of the whole delivery,
    not a per-segment duration.  This is what keeps cut points aligned across
    the whole programme.
    """
    return round_half_up(Fraction(frames * sample_rate, 1) / fps)


def sample_boundaries(frame_bounds: list[int], sample_rate: int,
                      fps: Fraction) -> list[int]:
    """Map cumulative frame boundaries to cumulative sample boundaries."""
    return [frames_to_samples(frame, sample_rate, fps) for frame in frame_bounds]


def format_timecode(seconds: Fraction, fps: Fraction | None = None) -> str:
    """Format seconds as ``HH:MM:SS.mmm`` (optionally with frame suffix)."""
    total_ms = round_half_up(seconds * 1000)
    hours, rem = divmod(total_ms, 3_600_000)
    minutes, rem = divmod(rem, 60_000)
    secs, millis = divmod(rem, 1000)
    text = f"{hours:02d}:{minutes:02d}:{secs:02d}.{millis:03d}"
    if fps is not None and fps > 0:
        frames = round_half_up(seconds * fps)
        text += f" (frame {frames})"
    return text


def rational_text(value: Fraction) -> str:
    """Return ``num/den`` in the compact form ffmpeg expects."""
    if value.denominator == 1:
        return str(value.numerator)
    return f"{value.numerator}/{value.denominator}"
