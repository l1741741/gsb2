"""区域(ROI)加载与点的深度归属。

区域 JSON 示例:
{
  "regions": [
    {"name": "near_block", "depth": "near", "x": 40, "y": 60, "w": 90, "h": 70},
    {"name": "far_wall",   "depth": "far",  "x": 200, "y": 40, "w": 120, "h": 60}
  ],
  "points": [{"x": 120, "y": 80}],
  "expected_near_sign": "-"
}

坐标均为还原后的单眼像素尺度; depth 仅允许 near/far;
expected_near_sign 是该素材正常眼序下近物视差(dx=rx-lx)的符号,
常见并排采集为 "-"。
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field

from .errors import LayoutError
from .imaging import Match


@dataclass
class Region:
    name: str
    depth: str | None
    x: int
    y: int
    w: int
    h: int

    def contains(self, px: float, py: float) -> bool:
        return (self.x <= px < self.x + self.w
                and self.y <= py < self.y + self.h)


@dataclass
class RegionSpec:
    regions: list[Region] = field(default_factory=list)
    points: list[tuple[int, int]] = field(default_factory=list)
    expected_near_sign: str | None = None

    def depth_at(self, px: float, py: float) -> str | None:
        for r in self.regions:
            if r.contains(px, py):
                return r.depth
        return None


def load_region_file(path: str) -> RegionSpec:
    try:
        with open(path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
    except FileNotFoundError as exc:
        raise LayoutError(f"区域文件不存在: {path}") from exc
    except json.JSONDecodeError as exc:
        raise LayoutError(f"区域文件不是合法 JSON: {path}: {exc}") from exc

    spec = RegionSpec()
    for item in data.get("regions", []):
        try:
            depth = item.get("depth")
            if depth not in (None, "near", "far"):
                raise LayoutError(f"区域 depth 仅允许 near/far: {item}")
            spec.regions.append(Region(
                name=str(item["name"]),
                depth=depth,
                x=int(item["x"]), y=int(item["y"]),
                w=int(item["w"]), h=int(item["h"]),
            ))
        except (KeyError, TypeError, ValueError) as exc:
            raise LayoutError(f"区域条目缺字段或类型错误: {item}") from exc
    for item in data.get("points", []):
        spec.points.append((int(item["x"]), int(item["y"])))
    sign = data.get("expected_near_sign")
    if sign is not None and sign not in ("+", "-"):
        raise LayoutError("expected_near_sign 只允许 '+' 或 '-'")
    spec.expected_near_sign = sign
    return spec


def assign_depths(matches: list[Match], spec: RegionSpec) -> None:
    """把每个对应点按左眼坐标归入 near/far 区域(原地修改)。"""
    for m in matches:
        m.depth = spec.depth_at(m.lx, m.ly)
