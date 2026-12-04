"""清单时间规格解析。

全工具唯一的一套时间填写 / 取整规则（README 中同样公开）：

1. **采样数**：纯整数（JSON 整数、或不带小数点与单位的数字串），表示从文件
   起点开始的 0-based 采样帧序号，原样使用，不做任何取整。也可用
   ``smp`` / ``samples`` / ``sample`` / ``frame`` / ``frames`` 后缀显式标注。
2. **十进制秒**：带小数点的裸数字（如 ``1.25``），或带 ``s`` / ``sec`` /
   ``second`` 后缀的数字（如 ``1.25s``）。转换公式：

   .. math::  samples = \\operatorname{round\\_half\\_up}(seconds \\times sample\\_rate)

   即“四舍五入”到最近采样；恰好落在半采样（``.5``）时向上进一位。计算用
   :class:`decimal.Decimal` 精确完成，不经过二进制浮点。
3. 同一位置无论出现在 ``start`` / ``end`` / ``margin_before`` /
   ``margin_after`` 都走本模块同一个函数，不存在第二套规则。
"""

from __future__ import annotations

import re
from decimal import Decimal, ROUND_HALF_UP
from typing import Any, Union

__all__ = [
    "TimeSpecError",
    "parse_time_spec",
    "seconds_to_samples",
    "samples_to_seconds",
]

NumberLike = Union[int, float, str]

_SECONDS_UNITS = {"s", "sec", "secs", "second", "seconds"}
_SAMPLE_UNITS = {"smp", "smps", "sample", "samples", "frame", "frames"}

# 数字 + 可选字母单位；数字支持整数、小数、科学计数法。
_SPEC_RE = re.compile(
    r"^\s*(?P<num>[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)\s*"
    r"(?P<unit>[A-Za-z]*)\s*$"
)


class TimeSpecError(ValueError):
    """时间规格无法解析或不合法。"""


def seconds_to_samples(seconds: Decimal, sample_rate: int) -> int:
    """把十进制秒精确换算为采样数，半值向上取整（四舍五入）。"""
    if not isinstance(seconds, Decimal):
        seconds = Decimal(str(seconds))
    if seconds < 0:
        raise TimeSpecError("时间不能为负数")
    if sample_rate <= 0:
        raise TimeSpecError(f"采样率非法: {sample_rate}")
    product = seconds * Decimal(int(sample_rate))
    return int(product.to_integral_value(rounding=ROUND_HALF_UP))


def samples_to_seconds(samples: int, sample_rate: int) -> Decimal:
    """采样数换算回十进制秒（仅用于报告展示，不参与切割决策）。"""
    return Decimal(int(samples)) / Decimal(int(sample_rate))


def _require_nonneg(value: int, raw: Any, field: str) -> int:
    if value < 0:
        raise TimeSpecError(f"{field}={raw!r} 不能为负数")
    return value


def parse_time_spec(value: NumberLike, sample_rate: int, field: str = "time") -> int:
    """把清单里的一个时间值解析为 0-based 采样帧序号（整数）。

    :param value: CSV/JSON 读入的原始值。
    :param sample_rate: 源 WAV 的采样率。
    :param field: 字段名，用于错误信息。
    """
    if isinstance(value, bool):  # bool 是 int 的子类，必须先排除
        raise TimeSpecError(f"{field}={value!r} 不是有效的时间规格")

    if isinstance(value, int):
        # JSON 中的整数：采样数。
        return _require_nonneg(value, value, field)

    if isinstance(value, float):
        # JSON 中的小数：按十进制秒处理（用最短十进制表示避免 0.1+0.2 类误差）。
        try:
            return seconds_to_samples(Decimal(str(value)), sample_rate)
        except TimeSpecError:
            raise
        except Exception as exc:  # pragma: no cover - 防御
            raise TimeSpecError(f"{field}={value!r} 无法解析为秒") from exc

    if not isinstance(value, str):
        raise TimeSpecError(f"{field}={value!r} 类型不受支持")

    text = value.strip()
    match = _SPEC_RE.match(text)
    if not match:
        raise TimeSpecError(
            f"{field}={value!r} 无法识别：请填整数采样数（如 44100）"
            f"或十进制秒（如 1.5、1.5s）"
        )

    num_text = match.group("num")
    unit = match.group("unit").lower()
    is_decimal = ("." in num_text) or ("e" in num_text.lower())

    if unit in _SAMPLE_UNITS:
        if is_decimal:
            raise TimeSpecError(
                f"{field}={value!r} 带采样单位时必须是整数采样数"
            )
        return _require_nonneg(int(num_text), value, field)

    if unit in _SECONDS_UNITS:
        try:
            return seconds_to_samples(Decimal(num_text), sample_rate)
        except TimeSpecError:
            raise
        except Exception as exc:
            raise TimeSpecError(f"{field}={value!r} 的秒数无法解析") from exc

    if unit:
        raise TimeSpecError(
            f"{field}={value!r} 含未知单位 {unit!r}；"
            f"支持的单位: s/sec/second（秒）、smp/sample/frame（采样）"
        )

    # 无单位：含小数点/指数按秒，纯整数按采样数。
    if is_decimal:
        try:
            return seconds_to_samples(Decimal(num_text), sample_rate)
        except TimeSpecError:
            raise
        except Exception as exc:
            raise TimeSpecError(f"{field}={value!r} 的秒数无法解析") from exc
    return _require_nonneg(int(num_text), value, field)
