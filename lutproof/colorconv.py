"""码值与归一化浮点之间的转换、输出量化。

全程 float64 处理；只有写出 PNG 时调用 :func:`quantize_code` 做一次量化。
"""
from __future__ import annotations

import math
from typing import Sequence

from . import MAX_CODE


def norm_to_code(v: float, depth: int) -> int:
    """归一化 [0,1] 浮点 -> 指定位深整数码（四舍五入，夹取到满量程）。"""
    if depth not in MAX_CODE:
        raise ValueError(f"不支持的输出位深: {depth}")
    m = MAX_CODE[depth]
    if not math.isfinite(v):
        # 理论上 LUT 数据都是有限数；出现 NaN/Inf 时按最接近的边界处理
        v = 0.0 if math.isnan(v) or v < 0 else 1.0
    v = 0.0 if v < 0.0 else (1.0 if v > 1.0 else v)
    return int(math.floor(v * m + 0.5))


def code_to_norm(code: int, depth: int) -> float:
    return code / MAX_CODE[depth]


def quantize_sequence(values: Sequence[float], depth: int) -> list[int]:
    return [norm_to_code(v, depth) for v in values]


def fmt_num(v: float, digits: int = 6) -> str:
    """终端/报告里的紧凑浮点表示：保留 digits 位有效，去掉多余 0。"""
    if v == 0:
        return "0"
    return f"{v:.{digits}g}"
