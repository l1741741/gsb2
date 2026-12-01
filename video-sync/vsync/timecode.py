"""Program timecode parsing, formatting and the cross-midnight date rule.

Timeline coordinate
-------------------
The program replay clock is modelled as one continuous timeline whose zero is
local midnight of the declared *program date* (``program.date`` in a manifest).
Coordinates are exact :class:`fractions.Fraction` seconds and are allowed to
reach or exceed ``86400`` after midnight: the calendar date rolls over instead
of the HH field wrapping back to 0.

Timecode conventions
--------------------
A label ``HH:MM:SS:FF`` (non-drop) or ``HH:MM:SS;FF`` (SMPTE drop-frame) is
decoded under a :class:`ClockSpec`:

* Integer rates (24/25/30/50/60) count frames on their own exact grid, so
  ``coord = total_frames / rate``.
* ``29.97`` / ``59.94`` with drop-frame counting use the canonical SMPTE
  skip rule (frame numbers 0,1 — or 0..3 for 59.94 — are skipped at the start
  of every minute except minutes divisible by 10).  The corrected frame index
  sits on the rational grid ``30000/1001`` / ``60000/1001``.
* ``23.976`` is accepted as a media rate; when it is used as a *label* clock
  the common 24-frame label counting is used (frame fields 0..23), which is
  exactly the nominal-vs-actual mismatch the mapping layer handles by time
  rather than by nominal frame number.

Also accepted: ``HH:MM:SS.mmm`` fractional seconds and an optional leading
calendar date ``YYYY-MM-DD`` / ``YYYY/MM/DD`` separated by space or ``T``.
``24:00:00:00`` is accepted as the boundary instant equal to next-day
``00:00:00:00`` (coordinate 86400).
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import date, timedelta
from fractions import Fraction
from typing import Optional

SECONDS_PER_DAY = 86400

#: Common broadcast / cinema frame rates as exact rationals.
RATE_PRESETS: dict[str, Fraction] = {
    "23.976": Fraction(24000, 1001),
    "24.0": Fraction(24, 1),
    "24": Fraction(24, 1),
    "25": Fraction(25, 1),
    "29.97": Fraction(30000, 1001),
    "30.0": Fraction(30, 1),
    "30": Fraction(30, 1),
    "50": Fraction(50, 1),
    "59.94": Fraction(60000, 1001),
    "60.0": Fraction(60, 1),
    "60": Fraction(60, 1),
}


class TimecodeError(ValueError):
    """Raised when a timecode string or rate cannot be interpreted."""


def parse_rate(text: str | Fraction) -> Fraction:
    """Parse a frame rate such as ``25``, ``29.97`` or ``30000/1001``."""
    if isinstance(text, Fraction):
        return text
    s = str(text).strip()
    if not s:
        raise TimecodeError("空帧率")
    if s in RATE_PRESETS:
        return RATE_PRESETS[s]
    if "/" in s:
        try:
            num, den = s.split("/", 1)
            return Fraction(int(num.strip()), int(den.strip()))
        except (ValueError, ZeroDivisionError) as exc:
            raise TimecodeError(f"无法解析帧率 {text!r}") from exc
    try:
        return Fraction(s)
    except ValueError:
        try:
            return Fraction(float(s)).limit_denominator(100000)
        except ValueError as exc:
            raise TimecodeError(f"无法解析帧率 {text!r}") from exc


@dataclass(frozen=True)
class ClockSpec:
    """How program timecode labels are counted.

    ``rate`` is the real frame rate of the clock grid.  For non-drop labels
    whose rate is non-integer (e.g. 23.976 labelled at 24), ``label_rate``
    is the integer rate the HH:MM:SS:FF fields count at; it defaults to the
    nearest integer.
    """

    rate: Fraction
    drop_frame: bool = False
    label_rate: Fraction = Fraction(0)  # 0 => derive

    def __post_init__(self) -> None:
        if self.label_rate == 0:
            if self.drop_frame:
                if self.rate == RATE_PRESETS["29.97"]:
                    object.__setattr__(self, "label_rate", Fraction(30, 1))
                elif self.rate == RATE_PRESETS["59.94"]:
                    object.__setattr__(self, "label_rate", Fraction(60, 1))
                else:
                    raise TimecodeError("丢帧时码只支持 29.97 与 59.94 帧率")
            elif self.rate.denominator == 1:
                object.__setattr__(self, "label_rate", self.rate)
            else:
                object.__setattr__(self, "label_rate", Fraction(int(round(float(self.rate))), 1))

    @property
    def label_base(self) -> int:
        return self.label_rate.numerator  # label_rate is always an integer

    @property
    def drop_count(self) -> int:
        if not self.drop_frame:
            return 0
        return 2 if self.rate == RATE_PRESETS["29.97"] else 4

    def describe(self) -> str:
        kind = "drop-frame" if self.drop_frame else "non-drop"
        return f"{_rate_text(self.rate)} {kind} (label {self.label_base}fps)"


def spec_for(rate_text: str | Fraction, drop_frame: bool = False) -> ClockSpec:
    return ClockSpec(rate=parse_rate(rate_text), drop_frame=drop_frame)


def _rate_text(rate: Fraction) -> str:
    if rate.denominator == 1:
        return str(rate.numerator)
    # Show the familiar decimal for the NTSC / cinema rational rates.
    if rate == RATE_PRESETS["23.976"]:
        return "23.976"
    if rate == RATE_PRESETS["29.97"]:
        return "29.97"
    if rate == RATE_PRESETS["59.94"]:
        return "59.94"
    return f"{rate.numerator}/{rate.denominator}"


# ---------------------------------------------------------------------------
# Drop-frame arithmetic (canonical SMPTE ST 12-1 formulas)
# ---------------------------------------------------------------------------

def df_decode(h: int, m: int, s: int, f: int, base: int, drop: int) -> int:
    """Decode a DF label to its true frame index on the rational grid."""
    total_minutes = h * 60 + m
    nominal = ((h * 60 + m) * 60 + s) * base + f
    skipped = drop * (total_minutes - total_minutes // 10)
    return nominal - skipped


def df_encode(n: int, base: int, drop: int) -> tuple[int, int, int, int]:
    """Encode a true grid frame index into a DF label (h, m, s, f).

    ``n`` is the frame index produced by :func:`df_decode` (or the matching
    grid count).  Minute ``k`` owns ``base*60 - (drop if k % 10 else 0)``
    existing labels; the skipped labels at the start of non-decimal minutes
    never appear.
    """
    if n < 0:
        raise TimecodeError(f"丢帧帧号不能为负: {n}")

    def minute_start(k: int) -> int:
        # Frames owned by minutes [0, k): k*base*60 minus skipped minute
        # starts among 0..k-1 (count = k - ceil(k/10)).
        skipped_minutes = k - (k + 9) // 10
        return k * base * 60 - drop * skipped_minutes

    hi = 24 * 60 + 2
    lo = 0
    while minute_start(hi) <= n:
        hi *= 2
    while lo + 1 < hi:
        mid = (lo + hi) // 2
        if minute_start(mid) <= n:
            lo = mid
        else:
            hi = mid
    minute = lo
    offset = n - minute_start(minute)
    codes = base * 60 - (drop if minute % 10 != 0 else 0)
    if offset >= codes:  # pragma: no cover - defensive
        raise TimecodeError(f"丢帧编码越界 n={n} minute={minute} offset={offset}")

    if minute % 10 != 0:
        first_second_codes = base - drop  # s=0: f=drop..base-1
        if offset < first_second_codes:
            sec = 0
            frame = drop + offset
        else:
            q = offset - first_second_codes
            sec = 1 + q // base
            frame = q % base
    else:
        sec = offset // base
        frame = offset % base
    return minute // 60, minute % 60, sec, frame


# ---------------------------------------------------------------------------
# Parsing
# ---------------------------------------------------------------------------

_TC_RE = re.compile(
    r"^\s*(?:(?P<date>\d{4}[-/]\d{1,2}[-/]\d{1,2})[ T]?)?"
    r"(?P<h>\d{1,2}):(?P<m>\d{1,2}):(?P<s>\d{1,2})"
    r"(?:(?P<sep>[:;.])(?P<f>\d{1,3}))?\s*$"
)
_DATE_RE = re.compile(r"^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$")


@dataclass(frozen=True)
class TCValue:
    """A parsed timecode tied to a timeline origin date."""

    text: str
    coord: Fraction          # seconds from origin_date 00:00 (may be >= 86400)
    date: date               # calendar date this label belongs to
    tod: Fraction            # seconds within ``date`` (0..86400, 86400 only for 24:00)
    spec: ClockSpec
    drop_frame: bool
    h: int
    m: int
    s: int
    f: int

    def iso_label(self) -> str:
        sep = ";" if self.drop_frame else ":"
        return f"{self.h:02d}:{self.m:02d}:{self.s:02d}{sep}{self.f:02d}"

    def full_label(self) -> str:
        return f"{self.date.isoformat()} {self.iso_label()}"


def _parse_date_token(token: str) -> date:
    mt = _DATE_RE.match(token.strip())
    if not mt:
        raise TimecodeError(f"无法解析日期 {token!r}（需要 YYYY-MM-DD）")
    y, mo, d = map(int, mt.groups())
    try:
        return date(y, mo, d)
    except ValueError as exc:
        raise TimecodeError(f"非法日期 {token!r}") from exc


def parse_tc(
    text: str,
    spec: ClockSpec,
    origin_date: date,
    default_date: Optional[date] = None,
) -> TCValue:
    """Parse a timecode string into a :class:`TCValue`.

    ``origin_date`` is the program date whose midnight is coordinate zero
    (the manifest's program date).  An undated label is assigned to
    ``default_date`` (defaults to ``origin_date``); an explicit date in the
    string always wins and contributes the day offset to the coordinate.
    """
    if default_date is None:
        default_date = origin_date
    raw = str(text).strip()
    mt = _TC_RE.match(raw)
    if not mt:
        raise TimecodeError(
            f"无法解析时码 {text!r}；支持 HH:MM:SS:FF、HH:MM:SS;FF、HH:MM:SS.mmm，"
            f"可带 YYYY-MM-DD 日期前缀"
        )

    h, m, s = int(mt.group("h")), int(mt.group("m")), int(mt.group("s"))
    sep = mt.group("sep") or ":"
    f_token = mt.group("f")
    date_token = mt.group("date")
    label_date = _parse_date_token(date_token) if date_token else default_date

    if m >= 60 or s >= 60:
        raise TimecodeError(f"时码分/秒越界: {text!r}")
    if h > 24:
        raise TimecodeError(f"时码小时越界: {text!r}")

    drop = spec.drop_frame or sep == ";"
    if sep == ";" and not spec.drop_frame:
        # A semicolon always denotes drop-frame counting for this label.
        spec = ClockSpec(rate=spec.rate, drop_frame=True)
    if drop and not spec.drop_frame:
        spec = ClockSpec(rate=spec.rate, drop_frame=True)

    base = spec.label_base
    drop_count = spec.drop_count

    if sep == ".":
        # Fractional seconds: f_token is the fractional part (1-3 digits,
        # interpreted as milliseconds when 3 digits; exact for any length).
        frac = Fraction(int(f_token or "0"), 10 ** len(f_token or "0"))
        tod = Fraction(h * 3600 + m * 60 + s) + frac
        f_field = int(frac * base)  # frame-ish field for display only
        if h == 24:
            tod = SECONDS_PER_DAY
        coord = Fraction((label_date - origin_date).days) * SECONDS_PER_DAY + tod
        return TCValue(raw, coord, label_date, tod, spec, False, h, m, s, f_field)

    f = int(f_token) if f_token else 0
    if h == 24:
        if not (m == 0 and s == 0 and f == 0):
            raise TimecodeError(f"24 点写法只允许 24:00:00:00: {text!r}")
        tod = Fraction(SECONDS_PER_DAY)
        coord = Fraction((label_date - origin_date).days) * SECONDS_PER_DAY + tod
        return TCValue(raw, coord, label_date, tod, spec, spec.drop_frame, 0, 0, 0, 0)

    if f >= base:
        raise TimecodeError(
            f"帧号 {f} 超出 {base}fps 时码范围 0..{base - 1}: {text!r}"
        )

    if spec.drop_frame:
        total_minutes = h * 60 + m
        if total_minutes % 10 != 0 and s == 0 and f < drop_count:
            raise TimecodeError(
                f"{text!r} 是丢帧时码中被跳掉的帧号"
                f"（非整十分钟的分钟开头只保留帧 {drop_count}..{base - 1}）"
            )
        n = df_decode(h, m, s, f, base, drop_count)
        tod = n / spec.rate
        day_origin = Fraction((label_date - origin_date).days) * SECONDS_PER_DAY
        coord = day_origin + tod
        return TCValue(raw, coord, label_date, tod, spec, True, h, m, s, f)

    n = h * 3600 * base + m * 60 * base + s * base + f
    tod = Fraction(n, base)
    day_origin = Fraction((label_date - origin_date).days) * SECONDS_PER_DAY
    coord = day_origin + tod
    return TCValue(raw, coord, label_date, tod, spec, False, h, m, s, f)


# ---------------------------------------------------------------------------
# Formatting (coordinate -> label)
# ---------------------------------------------------------------------------

def format_coord(
    coord: Fraction | float | int,
    spec: ClockSpec,
    origin_date: date,
    *,
    clamp_df: bool = True,
) -> tuple[date, str]:
    """Format a continuous coordinate as ``(calendar_date, TC label)``.

    The label identifies the program frame shown at that instant on the
    spec's frame grid.  Returns the date the label belongs to (which rolls
    over at midnight).
    """
    c = coord if isinstance(coord, Fraction) else Fraction(coord)
    day_offset = int(c // SECONDS_PER_DAY)  # floor for negative coords too
    tod = c - Fraction(day_offset) * SECONDS_PER_DAY
    label_date = origin_date + timedelta(days=day_offset)

    if spec.drop_frame:
        n = (tod * spec.rate).numerator // (tod * spec.rate).denominator
        day_codes = 24 * 60 * spec.label_base * 60 - spec.drop_count * (
            24 * 60 - (24 * 60 + 9) // 10
        )
        if clamp_df and n >= day_codes:
            n = day_codes - 1
        h, m, s, f = df_encode(int(n), spec.label_base, spec.drop_count)
        sep = ";"
    else:
        base = spec.label_base
        n = (tod * base).numerator // (tod * base).denominator
        h = n // (3600 * base)
        rem = n % (3600 * base)
        m = rem // (60 * base)
        rem %= 60 * base
        s = rem // base
        f = rem % base
        if h >= 24:  # pragma: no cover - tod < 86400 keeps h <= 23
            h = 23
        sep = ":"
    return label_date, f"{h:02d}:{m:02d}:{s:02d}{sep}{f:02d}"


def format_full(coord: Fraction | float | int, spec: ClockSpec, origin_date: date) -> str:
    d, label = format_coord(coord, spec, origin_date)
    return f"{d.isoformat()} {label}"


def tc_to_seconds(text: str, rate_text: str = "25", drop_frame: bool = False) -> float:
    """Convenience wrapper used by CLI ``tc`` and quick scripts."""
    spec = spec_for(rate_text, drop_frame)
    return float(parse_tc(text, spec, date(2000, 1, 1)).coord)
