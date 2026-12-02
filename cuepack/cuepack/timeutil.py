"""时间解析与样本网格换算。

表中的时间统一以「秒」为内部表示，同时兼容教学组常见的
``MM:SS.mmm`` / ``HH:MM:SS.mmm`` 写法（也允许带 ``s`` / 「秒」后缀）。
所有与音频样本相关的换算都经过 :func:`to_samples` 的四舍五入，
保证规划、抽取、混音使用同一条样本网格。
"""

from __future__ import annotations

import re
from typing import Union

Number = Union[int, float]

_TIME_COLON_RE = re.compile(
    r"^\s*(?:(?P<h>\d+):)?(?P<m>\d{1,2}):(?P<s>\d{1,2}(?:\.\d+)?)\s*$"
)
_PLAIN_RE = re.compile(r"^\s*([+-]?\d+(?:\.\d+)?)\s*(?:s|秒)?\s*$", re.IGNORECASE)


def parse_time(value, *, field: str = "时间") -> float:
    """把表格里的时间值解析成秒（float）。

    接受：``12.5``、``12``、``12.5s``、``12.5秒``、``01:23.500``、
    ``1:02:03.25``。空值抛 :class:`ValueError`。
    """
    if value is None:
        raise ValueError(f"{field}为空")
    if isinstance(value, bool):
        raise ValueError(f"{field}不是合法时间: {value!r}")
    if isinstance(value, (int, float)):
        return float(value)

    text = str(value).strip()
    if text == "":
        raise ValueError(f"{field}为空")

    m = _TIME_COLON_RE.match(text)
    if m:
        minutes = int(m.group("m"))
        seconds = float(m.group("s"))
        if minutes >= 60 or seconds >= 60:
            raise ValueError(f"{field}时间码分/秒越界: {value!r}")
        seconds += minutes * 60
        if m.group("h") is not None:
            seconds += int(m.group("h")) * 3600
        return seconds

    m = _PLAIN_RE.match(text)
    if m:
        return float(m.group(1))

    raise ValueError(f"{field}无法解析: {value!r}（支持秒数或 HH:MM:SS.mmm）")


def to_samples(seconds: float, sample_rate: int) -> int:
    """秒 → 样本帧序号（四舍五入到最近整数帧）。"""
    return int(round(seconds * sample_rate))


def samples_to_seconds(samples: int, sample_rate: int) -> float:
    return samples / float(sample_rate)


def fmt_timecode(seconds: float, digits: int = 3) -> str:
    """把秒格式化成 ``HH:MM:SS.mmm``（清单/日志用）。"""
    if seconds < 0:
        sign = "-"
        seconds = -seconds
    else:
        sign = ""
    total_ms = int(round(seconds * 1000))
    h, rem = divmod(total_ms, 3_600_000)
    m, rem = divmod(rem, 60_000)
    s, ms = divmod(rem, 1000)
    if digits == 0:
        return f"{sign}{h:02d}:{m:02d}:{s:02d}"
    scale = 10 ** (digits - 3) if digits >= 3 else 1
    # digits<3 时按比例截断显示
    shown_ms = ms if digits == 3 else int(ms / (1000 // 10**digits)) if digits < 3 else ms
    if digits < 3:
        return f"{sign}{h:02d}:{m:02d}:{s:02d}.{shown_ms:0{digits}d}"
    return f"{sign}{h:02d}:{m:02d}:{s:02d}.{ms:03d}"


def fmt_sec(seconds: float, digits: int = 3) -> str:
    """秒的定点小数表示，避免 CSV 里出现浮点长尾。"""
    return f"{seconds:.{digits}f}"
