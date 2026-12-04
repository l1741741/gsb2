"""精确时间表示与解析。

清单里的时间可以是:

* JSON 数字 / 普通小数字符串 —— 秒 (按十进制精确处理, 不经过 float 误差);
* ``"1500ms"`` —— 毫秒;
* ``"1/30"`` —— 精确分数秒 (机器重启后时间戳归零这类场景需要无误差表达);
* ``"1.5s"`` —— 带秒后缀;
* ``"00:00:01.500"`` / ``"1:02.5"`` —— 时:分:秒(可带小数)。

内部一律使用 :class:`fractions.Fraction`, 保证计划阶段的边界是精确有理数;
只有在交给 ffmpeg 或写报告时才转成十进制字符串。
"""

from __future__ import annotations

import math
import re
from decimal import Decimal
from fractions import Fraction
from typing import Union

Time = Fraction

Number = Union[int, float, str, Fraction]


class TimeParseError(ValueError):
    """清单时间值无法解析。"""


_CLOCK_RE = re.compile(r"^(?:(\d+):)?(\d{1,2}):(\d{2}(?:\.\d+)?)$")
_MS_RE = re.compile(r"^([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:/\d+)?)\s*ms$", re.IGNORECASE)
_SEC_RE = re.compile(r"^([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:/\d+)?)\s*s$", re.IGNORECASE)
_FRACTION_RE = re.compile(r"^[+-]?\d+/\d+$")


def _numeric(token: str) -> Fraction:
    """把 ``1.5`` / ``1/3`` / ``1e-3`` 之类的数值 token 精确转成 Fraction。"""
    token = token.strip()
    if "/" in token:
        return Fraction(token)
    # Decimal 能精确接受普通小数与科学计数法; Fraction(Decimal) 不引入二进制误差。
    return Fraction(Decimal(token))


def parse_time(value: Number, *, field: str = "时间") -> Time:
    """把清单中的时间值解析为以秒为单位的精确 Fraction。"""
    if value is None:
        raise TimeParseError(f"{field}: 缺少时间值")
    if isinstance(value, bool):
        raise TimeParseError(f"{field}: 时间值不能是布尔值 {value!r}")
    if isinstance(value, Fraction):
        return value
    if isinstance(value, int):
        return Fraction(value, 1)
    if isinstance(value, float):
        # JSON 里的数字经 Python float 传入; 用 str() 取回它的最短十进制表示。
        return Fraction(str(value))
    if not isinstance(value, str):
        raise TimeParseError(f"{field}: 不支持的时间类型 {type(value).__name__}: {value!r}")

    s = value.strip()
    if not s:
        raise TimeParseError(f"{field}: 时间字符串为空")

    m = _CLOCK_RE.match(s)
    if m:
        hours = int(m.group(1) or 0)
        minutes = int(m.group(2))
        seconds = _numeric(m.group(3))
        if minutes >= 60:
            raise TimeParseError(f"{field}: 时钟格式分钟必须小于 60: {value!r}")
        return Fraction(hours * 3600 + minutes * 60) + seconds

    m = _MS_RE.match(s)
    if m:
        return _numeric(m.group(1)) / 1000

    m = _SEC_RE.match(s)
    if m:
        return _numeric(m.group(1))

    if _FRACTION_RE.match(s):
        return Fraction(s)

    try:
        return _numeric(s)
    except Exception as exc:  # noqa: BLE001 - 统一转成清单错误
        raise TimeParseError(
            f"{field}: 无法解析时间 {value!r}; 支持秒数(如 1.5)、毫秒(如 '1500ms')、"
            f"精确分数(如 '1/30')或时钟(如 '00:00:01.5')"
        ) from exc


def round_half_up(x: Time) -> int:
    """非负有理数四舍五入到整数 (0.5 向上)。

    所有计划边界都在非负输出时间轴上, 因此不需要处理负数。
    """
    if x < 0:
        raise ValueError(f"round_half_up 只接受非负时间, 得到 {x}")
    return math.floor(x + Fraction(1, 2))


def grid_index(time_s: Time, rate: Fraction) -> int:
    """把时间边界吸附到指定帧率/采样率网格上的整数序号 (全局唯一规则)。"""
    return round_half_up(time_s * rate)


def ffmpeg_time(time_s: Time, digits: int = 12) -> str:
    """转成 ffmpeg 滤镜选项可接受的高精度十进制秒字符串。"""
    return f"{float(time_s):.{digits}f}"


def decimal_str(time_s: Time, digits: int = 6) -> str:
    """报告用十进制字符串 (仅展示, 不参与计算)。"""
    return f"{float(time_s):.{digits}f}"


def clock_str(time_s: Time) -> str:
    """人类可读的 ``M:SS.mmm`` (超过一小时用 ``H:MM:SS.mmm``)。"""
    ms = round_half_up(time_s * 1000)
    sign = "-" if ms < 0 else ""
    ms = abs(ms)
    hours, rem = divmod(ms, 3_600_000)
    minutes, rem = divmod(rem, 60_000)
    seconds, millis = divmod(rem, 1000)
    if hours:
        return f"{sign}{hours}:{minutes:02d}:{seconds:02d}.{millis:03d}"
    return f"{sign}{minutes}:{seconds:02d}.{millis:03d}"
