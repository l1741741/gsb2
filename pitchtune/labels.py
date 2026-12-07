"""按采样号标注的音符区间。

标注文件为带表头的 CSV（逗号分隔，# 起始的行为注释）：

    start,end,f0,name
    24000,72000,220.0,长音A
    96000,120000,196.0,

- start/end：采样号（半开区间 [start, end)）
- f0：该段目标基频（Hz）
- name：可选，仅用于报告与重叠提示
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

import numpy as np


@dataclass(frozen=True)
class NoteLabel:
    start: int
    end: int
    target_f0: float
    name: str = ""

    @property
    def length(self) -> int:
        return self.end - self.start

    def describe(self) -> str:
        tag = f"“{self.name}” " if self.name else ""
        return f"{tag}[{self.start}, {self.end}) 目标 {self.target_f0:.2f} Hz"


class LabelOverlapError(ValueError):
    """两段标注重叠时抛出，消息里写明具体两段。"""


class LabelFormatError(ValueError):
    pass


def load_labels(path: str | Path) -> list[NoteLabel]:
    labels: list[NoteLabel] = []
    with open(path, "r", encoding="utf-8") as fh:
        for lineno, raw in enumerate(fh, start=1):
            line = raw.split("#", 1)[0].strip()
            if not line:
                continue
            parts = [p.strip() for p in line.split(",")]
            if lineno == 1 and not parts[0].lstrip("-").isdigit():
                # 表头行
                continue
            if len(parts) < 3:
                raise LabelFormatError(
                    f"标注文件第 {lineno} 行字段不足，需要 start,end,f0: {raw.rstrip()}"
                )
            try:
                start, end = int(parts[0]), int(parts[1])
                target = float(parts[2])
            except ValueError as exc:
                raise LabelFormatError(f"标注文件第 {lineno} 行数值无法解析: {raw.rstrip()}") from exc
            name = parts[3] if len(parts) > 3 else ""
            if end <= start:
                raise LabelFormatError(f"标注文件第 {lineno} 行要求 end > start: {raw.rstrip()}")
            if target <= 0:
                raise LabelFormatError(f"标注文件第 {lineno} 行目标频率必须为正: {raw.rstrip()}")
            labels.append(NoteLabel(start, end, target, name))

    if not labels:
        raise LabelFormatError(f"标注文件 {path} 中没有任何有效区间")
    _check_overlaps(labels)
    return labels


def _check_overlaps(labels: list[NoteLabel]) -> None:
    order = sorted(range(len(labels)), key=lambda i: (labels[i].start, labels[i].end))
    for a, b in zip(order, order[1:]):
        la, lb = labels[a], labels[b]
        if la.end > lb.start:  # 半开区间：端点相接不算重叠
            raise LabelOverlapError(
                "检测到重叠的音符区间：\n"
                f"  段 {a}: {la.describe()}\n"
                f"  段 {b}: {lb.describe()}\n"
                f"  重叠采样范围 [{lb.start}, {min(la.end, lb.end)})，"
                "请先修正标注再运行。"
            )


def validate_bounds(labels: list[NoteLabel], n_samples: int) -> None:
    for i, lab in enumerate(labels):
        if lab.start < 0 or lab.end > n_samples:
            raise LabelFormatError(
                f"段 {i} {lab.describe()} 超出音频长度（共 {n_samples} 个采样）"
            )


def label_mask(labels: list[NoteLabel], n_samples: int) -> np.ndarray:
    """布尔掩码：落在任一标注区间内的采样为 True（区间外原样保留的依据）。"""
    mask = np.zeros(n_samples, dtype=bool)
    for lab in labels:
        mask[lab.start:lab.end] = True
    return mask
