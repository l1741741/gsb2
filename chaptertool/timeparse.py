"""时间解析与格式化。

节目时钟可能写成秒数（``12.5``）、``MM:SS`` 或 ``HH:MM:SS.mmm``，
也可能带尾缀 ``s``。所有内部计算统一使用「秒（float）」。
"""

from __future__ import annotations

import math
import re
from typing import Union

TimeLike = Union[int, float, str, None]

_CLOCK_RE = re.compile(
    r"^\s*"
    r"(?:(?P<hours>\d+):)?"
    r"(?P<minutes>\d{1,2}):"
    r"(?P<seconds>\d{1,2}(?:[.,]\d+)?)"
    r"\s*s?\s*$",
    re.IGNORECASE,
)
_NUMBER_RE = re.compile(r"^\s*([+-]?\d+(?:\.\d*)?(?:[eE][+-]?\d+)?)\s*s?\s*$")


def parse_time(value: TimeLike, field: str = "time") -> float:
    """把多种时间写法解析为非负秒数。

    无法解析或为负数时抛出 ``ValueError``，由调用方记入校验报告。
    """
    if value is None:
        raise ValueError(f"{field} 为空")
    if isinstance(value, bool):
        raise ValueError(f"{field} 不是合法时间: {value!r}")
    if isinstance(value, (int, float)):
        seconds = float(value)
    else:
        text = str(value).strip()
        if text == "":
            raise ValueError(f"{field} 为空字符串")
        m = _NUMBER_RE.match(text)
        if m:
            seconds = float(m.group(1))
        else:
            mc = _CLOCK_RE.match(text)
            if not mc:
                raise ValueError(f"{field} 无法识别的时间格式: {value!r}")
            hours = int(mc.group("hours") or 0)
            minutes = int(mc.group("minutes"))
            sec_text = mc.group("seconds").replace(",", ".")
            seconds_val = float(sec_text)
            if seconds_val >= 60:
                raise ValueError(f"{field} 的秒数必须小于 60: {value!r}")
            if mc.group("hours") is not None and minutes >= 60:
                raise ValueError(f"{field} 的分钟数必须小于 60: {value!r}")
            seconds = hours * 3600 + minutes * 60 + seconds_val
    if seconds < 0 or not math.isfinite(seconds):
        raise ValueError(f"{field} 时间必须是非负有限秒数: {value!r}")
    return seconds


def format_clock(seconds: float, *, millis: bool = True) -> str:
    """把秒格式化为 ``HH:MM:SS.mmm``（报告/标签用）。"""
    if seconds < 0:
        seconds = 0.0
    total_ms = int(round(seconds * 1000))
    h, rem = divmod(total_ms, 3_600_000)
    m, rem = divmod(rem, 60_000)
    s, ms = divmod(rem, 1000)
    if millis:
        return f"{h:02d}:{m:02d}:{s:02d}.{ms:03d}"
    return f"{h:02d}:{m:02d}:{s:02d}"


def to_microseconds(seconds: float) -> int:
    return int(round(seconds * 1_000_000))
