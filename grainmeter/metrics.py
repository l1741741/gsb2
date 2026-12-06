"""由标签图计算区域统计量与前景面积对账。"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Sequence, Tuple

from .geom import adjacency


@dataclass
class Calibration:
    length_per_pixel: float = 1.0   # 每像素对应多少用户长度单位（如 mm/px）
    unit: str = "px"                # 长度单位名

    @property
    def area_unit(self) -> str:
        return f"{self.unit}^2" if self.unit not in ("px", "pixel", "像素") else "px^2"

    @classmethod
    def from_dict(cls, d: Optional[Dict[str, Any]]) -> "Calibration":
        if not d:
            return cls(1.0, "px")
        if "length_per_pixel" in d and d["length_per_pixel"] is not None:
            lpp = float(d["length_per_pixel"])
        elif "pixels_per_unit" in d and d["pixels_per_unit"]:
            lpp = 1.0 / float(d["pixels_per_unit"])
        elif "mm_per_pixel" in d and d["mm_per_pixel"]:
            lpp = float(d["mm_per_pixel"])
            d = dict(d); d.setdefault("unit", "mm")
        else:
            lpp = 1.0
        unit = str(d.get("unit") or ("mm" if "mm_per_pixel" in (d or {}) else "px"))
        if unit in ("pixel", "pixels", "像素"):
            unit = "px"
        return cls(lpp, unit)

    def to_dict(self) -> Dict[str, Any]:
        return {"length_per_pixel": self.length_per_pixel, "unit": self.unit,
                "pixels_per_unit": (1.0 / self.length_per_pixel) if self.length_per_pixel else None}


@dataclass
class RegionStat:
    label_id: int
    area_px: int
    cx_px: float
    cy_px: float
    bbox: Tuple[int, int, int, int]
    touches_border: bool
    neighbor_labels: List[int] = field(default_factory=list)

    def area_unit2(self, cal: Calibration) -> float:
        return self.area_px * cal.length_per_pixel ** 2

    def eq_diameter_px(self) -> float:
        return 2.0 * math.sqrt(self.area_px / math.pi)

    def eq_diameter_unit(self, cal: Calibration) -> float:
        return self.eq_diameter_px() * cal.length_per_pixel

    def centroid_unit(self, cal: Calibration) -> Tuple[float, float]:
        return self.cx_px * cal.length_per_pixel, self.cy_px * cal.length_per_pixel


def compute_region_stats(label_map: Sequence[int], w: int, h: int,
                         known_labels: Optional[Sequence[int]] = None) -> Dict[int, RegionStat]:
    """从标签图汇总每个非零标签的面积/质心/包围盒/贴边/邻接。"""
    areas: Dict[int, int] = {}
    sx: Dict[int, int] = {}
    sy: Dict[int, int] = {}
    bbox: Dict[int, List[int]] = {}
    for y in range(h):
        base = y * w
        for x in range(w):
            lab = label_map[base + x]
            if lab == 0:
                continue
            areas[lab] = areas.get(lab, 0) + 1
            sx[lab] = sx.get(lab, 0) + x
            sy[lab] = sy.get(lab, 0) + y
            b = bbox.get(lab)
            if b is None:
                bbox[lab] = [x, y, x, y]
            else:
                if x < b[0]: b[0] = x
                if y < b[1]: b[1] = y
                if x > b[2]: b[2] = x
                if y > b[3]: b[3] = y
    adj = adjacency(label_map, w, h)
    stats: Dict[int, RegionStat] = {}
    labels = list(known_labels) if known_labels is not None else sorted(areas)
    for lab in labels:
        if lab not in areas:
            continue
        a = areas[lab]
        b = bbox[lab]
        touches = b[0] == 0 or b[1] == 0 or b[2] == w - 1 or b[3] == h - 1
        stats[lab] = RegionStat(
            label_id=lab, area_px=a,
            cx_px=sx[lab] / a, cy_px=sy[lab] / a,
            bbox=(b[0], b[1], b[2], b[3]),
            touches_border=touches,
            neighbor_labels=sorted(adj.get(lab, set())),
        )
    # 若 known_labels 含图中不存在的标签（合并后退役），跳过
    return stats


def reconciliation(mask: Sequence[int], label_map: Sequence[int]) -> Dict[str, int]:
    """前景遮罩面积与标签图覆盖面积对账。

    返回 mask_foreground_px / labeled_px / background_in_mask? 等；
    不变量：mask 中每个前景像素必须恰有一个非零标签。
    """
    mask_fg = sum(1 for v in mask if v)
    labeled = sum(1 for v in label_map if v != 0)
    # 逐像素核对：mask=1 但 label=0（丢面积）与 mask=0 但 label!=0（越界分配）
    dropped = 0
    leaked = 0
    for m, l in zip(mask, label_map):
        if m and l == 0:
            dropped += 1
        elif not m and l != 0:
            leaked += 1
    return {
        "mask_foreground_px": mask_fg,
        "labeled_px": labeled,
        "unlabeled_foreground_px": dropped,
        "label_on_background_px": leaked,
        "difference_px": labeled - mask_fg,
    }
