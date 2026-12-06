"""乐器试音参考区间解析。

参考区间有两种来源,可以混用、重复给:

1. 命令行 ``--ref START:END:MINHZ:MAXHZ[:说明]``(秒、Hz)
2. 文本文件 ``--ref-file refs.txt``,每行一条,``#`` 开头为注释,
   空白/逗号分隔,字段同上;频率区间可省略,省略表示只约束时间。

参考只用于给检出结果打标签,从不参与门限判断,保证「先检出、后对照」。
"""

from __future__ import annotations

import math
from dataclasses import dataclass


@dataclass(frozen=True)
class ReferenceInterval:
    start: float
    end: float
    freq_min: float
    freq_max: float
    note: str

    def overlaps_time(self, start: float, end: float) -> bool:
        return start < self.end and end > self.start

    def overlaps_freq(self, freq_min: float, freq_max: float) -> bool:
        return freq_min < self.freq_max and freq_max > self.freq_min


def _parse_parts(parts: list[str], source: str, lineno: int | None) -> ReferenceInterval:
    where = f"{source} 第 {lineno} 行" if lineno is not None else f"参数 {source!r}"
    if len(parts) < 2:
        raise ValueError(f"{where}: 至少需要 起止时间 两个字段")
    try:
        start, end = float(parts[0]), float(parts[1])
    except ValueError as exc:
        raise ValueError(f"{where}: 起止时间必须是数字") from exc
    if not (0.0 <= start < end):
        raise ValueError(f"{where}: 需要满足 0 <= 起点 < 终点")

    freq_min, freq_max = 0.0, math.inf
    if len(parts) >= 4:
        try:
            freq_min, freq_max = float(parts[2]), float(parts[3])
        except ValueError as exc:
            raise ValueError(f"{where}: 频率必须是数字") from exc
        if not (0.0 <= freq_min < freq_max):
            raise ValueError(f"{where}: 需要满足 0 <= 频率下限 < 频率上限")
    note = parts[4] if len(parts) >= 5 else ""
    return ReferenceInterval(start, end, freq_min, freq_max, note)


def parse_ref_arg(text: str) -> ReferenceInterval:
    return _parse_parts(text.split(":"), text, None)


def parse_ref_file(path: str) -> list[ReferenceInterval]:
    refs: list[ReferenceInterval] = []
    with open(path, "r", encoding="utf-8") as fh:
        for lineno, raw in enumerate(fh, 1):
            line = raw.strip()
            if not line or line.startswith("#"):
                continue
            parts = [p for p in line.replace(",", " ").replace(":", " ").split() if p]
            # 说明文字可能含空格,取前 4 个数值字段后剩余整体作为说明。
            numeric, rest = parts[:4], parts[4:]
            refs.append(_parse_parts(numeric + [" ".join(rest)], path, lineno))
    return refs


def collect_refs(ref_args: list[str] | None, ref_files: list[str] | None) -> list[ReferenceInterval]:
    refs: list[ReferenceInterval] = []
    for arg in ref_args or []:
        refs.append(parse_ref_arg(arg))
    for path in ref_files or []:
        refs.extend(parse_ref_file(path))
    return refs
