"""交接表解析。

CSV（UTF-8，首行表头）列定义：

``stem,path,gain_l,gain_r,offset,invert_l,invert_r``

* ``stem``：分轨名，报告与诊断里用它指认候选轨，表内必须唯一。
* ``path``：PCM WAV 路径，相对交接表所在目录解析。
* ``gain_l`` / ``gain_r``：该轨送到母带左/右声道的增益。
  纯数字按线性倍率（如 ``0.5``）；带 ``dB`` 后缀或 ``dB:`` 前缀按分贝
  （如 ``-6.02dB``、``dB:-6.02``）。单声道分轨两列分别给出到左右的增益。
* ``offset``：整数采样偏移，从母带起点计时；正数晚到，负数提前（头部落出母带）。
* ``invert_l`` / ``invert_r``：该声道是否反相，取值 1/0、true/false、yes/no。
"""

from __future__ import annotations

import csv
import math
import os
from dataclasses import dataclass

from .errors import CheckerError

_REQUIRED = ("stem", "path", "gain_l", "gain_r", "offset",
             "invert_l", "invert_r")
_TRUE = {"1", "true", "yes", "y", "on"}
_FALSE = {"0", "false", "no", "n", "off", ""}


@dataclass(frozen=True)
class StemSpec:
    name: str
    path: str
    gain_l: float
    gain_r: float
    offset: int
    invert_l: bool
    invert_r: bool


def _parse_gain(text: str, row_no: int, col: str) -> float:
    token = text.strip()
    try:
        if token.lower().endswith("db"):
            return 10.0 ** (float(token[:-2]) / 20.0)
        if token.lower().startswith("db:"):
            return 10.0 ** (float(token[3:]) / 20.0)
        return float(token)
    except ValueError as exc:
        raise CheckerError(
            f"交接表第 {row_no} 行 {col}: 无法解析增益 {token!r}"
        ) from exc
    if not math.isfinite(gain):  # pragma: no cover - 防御
        raise CheckerError(f"交接表第 {row_no} 行 {col}: 增益非有限值")


def _parse_bool(text: str, row_no: int, col: str) -> bool:
    token = text.strip().lower()
    if token in _TRUE:
        return True
    if token in _FALSE:
        return False
    raise CheckerError(
        f"交接表第 {row_no} 行 {col}: 布尔值应为 1/0、true/false，得到 {text!r}"
    )


def parse_manifest(csv_path: str) -> list[StemSpec]:
    """读取并校验交接表，返回分轨规格列表（保持表内顺序）。"""
    try:
        with open(csv_path, "r", encoding="utf-8-sig", newline="") as fh:
            rows = list(csv.DictReader(fh))
    except OSError as exc:
        raise CheckerError(f"无法打开交接表 {csv_path}: {exc}") from exc

    if not rows:
        raise CheckerError(f"交接表 {csv_path} 没有数据行")
    missing = [c for c in _REQUIRED if c not in rows[0]]
    if missing:
        raise CheckerError(f"交接表缺少列: {', '.join(missing)}")

    base_dir = os.path.dirname(os.path.abspath(csv_path))
    specs: list[StemSpec] = []
    seen: set[str] = set()
    for i, row in enumerate(rows, start=2):  # 表头占第 1 行
        name = row["stem"].strip()
        if not name:
            raise CheckerError(f"交接表第 {i} 行: stem 名为空")
        if name in seen:
            raise CheckerError(f"交接表第 {i} 行: stem 名 {name!r} 重复")
        seen.add(name)

        rel = row["path"].strip()
        if not rel:
            raise CheckerError(f"交接表第 {i} 行: path 为空")
        path = rel if os.path.isabs(rel) else os.path.join(base_dir, rel)

        try:
            offset = int(row["offset"].strip())
        except ValueError as exc:
            raise CheckerError(
                f"交接表第 {i} 行 offset: 需要整数采样偏移，"
                f"得到 {row['offset']!r}"
            ) from exc

        specs.append(StemSpec(
            name=name,
            path=path,
            gain_l=_parse_gain(row["gain_l"], i, "gain_l"),
            gain_r=_parse_gain(row["gain_r"], i, "gain_r"),
            offset=offset,
            invert_l=_parse_bool(row["invert_l"], i, "invert_l"),
            invert_r=_parse_bool(row["invert_r"], i, "invert_r"),
        ))

    if not specs:  # pragma: no cover - 前面已拦截空表
        raise CheckerError("交接表没有可用分轨")
    return specs
