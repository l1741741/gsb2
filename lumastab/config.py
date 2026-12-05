"""配置与表格加载：取样框 boxes.csv 与镜头/保留区间 ranges.csv。

boxes.csv 列：
    name,x,y,w,h                 （像素坐标，左上原点，闭区域）

ranges.csv 列：
    start,end,type,note           （帧号闭区间，0 基）
    type ∈ shot | step | ramp    （别名见 RANGE_ALIASES）
      shot 镜头边界：边界前后各自独立估计，互不拉动
      step 保留的阶跃：不做平滑穿越
      ramp 保留的渐变区间：区间内亮度趋势原样保留
"""

from __future__ import annotations

import csv
from dataclasses import dataclass
from pathlib import Path

RANGE_ALIASES = {
    "shot": "shot", "cut": "shot", "镜头": "shot", "镜头边界": "shot",
    "step": "step", "jump": "step", "阶跃": "step", "突变": "step",
    "ramp": "ramp", "gradient": "ramp", "渐变": "ramp", "趋势": "ramp",
}


@dataclass(frozen=True)
class Box:
    name: str
    x: int
    y: int
    w: int
    h: int

    def validate(self, width: int, height: int) -> None:
        if self.w <= 0 or self.h <= 0:
            raise ValueError(f"取样框 {self.name} 宽高必须为正数")
        if self.x < 0 or self.y < 0:
            raise ValueError(f"取样框 {self.name} 坐标不能为负")
        if self.x + self.w > width or self.y + self.h > height:
            raise ValueError(
                f"取样框 {self.name} 超出画面（{width}x{height}）："
                f"x={self.x},y={self.y},w={self.w},h={self.h}"
            )


@dataclass(frozen=True)
class RangeSpec:
    start: int
    end: int
    type: str
    note: str = ""

    @property
    def frames(self) -> range:
        return range(self.start, self.end + 1)


def load_boxes(path: str | Path, width: int, height: int) -> list[Box]:
    boxes: list[Box] = []
    with open(path, newline="", encoding="utf-8-sig") as f:
        reader = csv.DictReader(f)
        required = {"name", "x", "y", "w", "h"}
        if not reader.fieldnames or not required.issubset(reader.fieldnames):
            raise ValueError(f"{path} 必须包含列：name,x,y,w,h")
        seen: set[str] = set()
        for i, row in enumerate(reader, 2):
            name = row["name"].strip() or f"box{len(boxes) + 1}"
            if name in seen:
                raise ValueError(f"{path} 第 {i} 行取样框重名：{name}")
            seen.add(name)
            box = Box(
                name=name,
                x=int(row["x"]), y=int(row["y"]),
                w=int(row["w"]), h=int(row["h"]),
            )
            box.validate(width, height)
            boxes.append(box)
    if not boxes:
        raise ValueError(f"{path} 没有任何取样框")
    return boxes


def load_ranges(path: str | Path, n_frames: int) -> list[RangeSpec]:
    specs: list[RangeSpec] = []
    with open(path, newline="", encoding="utf-8-sig") as f:
        reader = csv.DictReader(f)
        required = {"start", "end", "type"}
        if not reader.fieldnames or not required.issubset(reader.fieldnames):
            raise ValueError(f"{path} 必须包含列：start,end,type[,note]")
        for i, row in enumerate(reader, 2):
            start, end = int(row["start"]), int(row["end"])
            if start < 0 or end < start:
                raise ValueError(f"{path} 第 {i} 行区间非法：{start}-{end}")
            if end >= n_frames:
                raise ValueError(
                    f"{path} 第 {i} 行区间 {start}-{end} 超出帧范围 0..{n_frames - 1}"
                )
            raw_type = row["type"].strip().lower()
            if raw_type not in RANGE_ALIASES:
                raise ValueError(
                    f"{path} 第 {i} 行类型 {raw_type!r} 不支持，"
                    f"可选：shot/cut、step/jump、ramp/gradient"
                )
            specs.append(
                RangeSpec(start, end, RANGE_ALIASES[raw_type],
                          (row.get("note") or "").strip())
            )
    specs.sort(key=lambda s: (s.start, s.end))
    # 同类允许相邻；不同类型重叠直接报错，避免语义冲突
    for a, b in zip(specs, specs[1:]):
        if b.start <= a.end and a.type != b.type:
            raise ValueError(f"区间类型冲突且重叠：{a} 与 {b}")
    return specs


def barrier_frames(specs: list[RangeSpec]) -> set[int]:
    """shot/step 涉及的帧全部作为平滑屏障；ramp 帧仅按区间整体保留。"""
    out: set[int] = set()
    for s in specs:
        if s.type in ("shot", "step"):
            out.update(s.frames)
    return out


def ramp_specs(specs: list[RangeSpec]) -> list[RangeSpec]:
    return [s for s in specs if s.type == "ramp"]


def shot_frames(specs: list[RangeSpec]) -> set[int]:
    out: set[int] = set()
    for s in specs:
        if s.type == "shot":
            out.update(s.frames)
    return out
