"""Bayer 坏点离线修补核心。

设计要点
--------
1. 修补只参考 **同色位**：Bayer 同色位物理间距为 2，R/B 平面取轴对齐邻居，
   G 平面额外包含两条对角线，绝不把别的 CFA 颜色揉进估计值。
2. 坏点集合一次性展开成掩码，聚在一起的坏点在收集参考时互相视为无效，
   因此缺陷簇只会被真实有效像素包围（搜索半径可调，默认同色晶格 3 环）。
3. 高反差边保护：把参考按穿过目标点的四条方向轴（水平、竖直、两条对角）
   分组，轴两侧都有有效参考时计算该轴的跨差。跨差超过 edge_threshold 的轴
   视为“跨边”，弃用；没有跨边轴时才回退为全部参考的稳健均值。
   所有可用轴都跨边时不强行插值，保留原值并记入未处理清单。
4. 纯函数、无随机、无输入顺序依赖：参考收集按固定环序，坐标先排序，
   统计量对称（均值/极差），结果对坏点表的排列不敏感。
"""

from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np

from .bayer import axis_of, color_at, same_color_offsets

DEFAULT_MAX_RING = 3
# 同色晶格半径（环数）上限，防止在成片缺损处无限扩张搜索。
HARD_MAX_RING = 16
DEFAULT_MIN_REFERENCES = 4
DEFAULT_EDGE_THRESHOLD_FRAC = 0.04
# 每个方向轴至少要有几个有效参考才允许参与方向性插值。
MIN_PER_AXIS = 2


@dataclass(frozen=True)
class RepairRecord:
    """单个坏点的处置结果（坐标均为裁片坐标）。"""

    crop_row: int
    crop_col: int
    sensor_row: int
    sensor_col: int
    color: str
    original: int
    replacement: int | None  # None 表示未修补、保留原值
    status: str  # repaired / insufficient_reference / edge_no_safe_axis
    method: str  # axis_mean / flat_mean / retained
    n_references: int
    axes_used: tuple[str, ...]
    min_gradient: int | None  # 采用轴中最小的轴跨差
    edge_threshold: int
    notes: str = ""


@dataclass
class RepairResult:
    image: np.ndarray
    records: list[RepairRecord] = field(default_factory=list)

    @property
    def unprocessed(self) -> list[RepairRecord]:
        return [r for r in self.records if r.status != "repaired"]


def build_defect_mask(
    shape: tuple[int, int], points: list[tuple[int, int]]
) -> np.ndarray:
    """由裁片坐标点集构造布尔掩码；越界点忽略（由调用方另行统计）。"""
    mask = np.zeros(shape, dtype=bool)
    h, w = shape
    for r, c in points:
        if 0 <= r < h and 0 <= c < w:
            mask[r, c] = True
    return mask


def _half_up_round(value: float, max_value: int) -> int:
    """确定性四舍五入（不用 np.round 的银行家舍入），并截断到位深范围。"""
    return int(min(max_value, max(0, np.floor(value + 0.5))))


def repair_defects(
    image: np.ndarray,
    defect_points_crop: list[tuple[int, int]],
    pattern: str,
    crop_origin: tuple[int, int] = (0, 0),
    max_ring: int = DEFAULT_MAX_RING,
    min_references: int = DEFAULT_MIN_REFERENCES,
    edge_threshold_frac: float = DEFAULT_EDGE_THRESHOLD_FRAC,
    max_value: int | None = None,
) -> RepairResult:
    """修补裁片上的人工标明坏点。

    Parameters
    ----------
    image:
        16 位灰度二维数组（uint16），即去马赛克前的 Bayer 裁片。
    defect_points_crop:
        坏点裁片坐标 ``(row, col)`` 列表，顺序不影响结果。
    pattern:
        裁片左上角对应的四种 Bayer 排列之一（RGGB/GRBG/GBRG/BGGR）。
        裁片真实色位由传感器坐标奇偶决定，见 ``crop_origin``。
    crop_origin:
        裁片左上角在原传感器上的 ``(row, col)``，允许为奇数；
        函数内部用传感器坐标取色，因此裁掉奇行/奇列后色位仍正确。
    max_ring:
        同色晶格搜索环数（1 环 = 物理距离 2 像素）。
    min_references:
        判定“参考充足”的有效同色位数量下限，低于它直接保留原值。
    edge_threshold_frac:
        轴跨差阈值占满量程的比例，默认 4%。
    max_value:
        满量程值，默认取该 dtype 的最大值（uint16 -> 65535）。
    """
    if image.ndim != 2:
        raise ValueError("image 必须是二维灰度数组")
    if not np.issubdtype(image.dtype, np.unsignedinteger):
        raise ValueError(f"image 必须是无符号整数类型，得到 {image.dtype}")
    if max_ring < 1 or max_ring > HARD_MAX_RING:
        raise ValueError(f"max_ring 需在 1..{HARD_MAX_RING} 之间")
    if min_references < 1:
        raise ValueError("min_references 必须 >= 1")
    if not 0.0 < edge_threshold_frac <= 1.0:
        raise ValueError("edge_threshold_frac 需在 (0, 1] 之间")

    if max_value is None:
        max_value = int(np.iinfo(image.dtype).max)
    edge_threshold = max(1, round(max_value * edge_threshold_frac))

    h, w = image.shape
    origin_r, origin_c = crop_origin
    work = image.copy()
    defect_mask = build_defect_mask((h, w), defect_points_crop)

    # 去重 + 排序：输出与输入坐标顺序完全无关。
    unique_sorted = sorted(set(defect_points_crop))
    records: list[RepairRecord] = []

    for r, c in unique_sorted:
        if not (0 <= r < h and 0 <= c < w):
            records.append(
                RepairRecord(
                    r,
                    c,
                    origin_r + r,
                    origin_c + c,
                    "?",
                    0,
                    None,
                    "out_of_crop",
                    "retained",
                    0,
                    (),
                    None,
                    edge_threshold,
                    "坐标落在裁片之外，未做任何处理",
                )
            )
            continue

        sr, sc = origin_r + r, origin_c + c
        color = color_at(pattern, sr, sc)
        kind = "G" if color == "G" else "RB"
        original = int(image[r, c])

        # 收集同色有效参考：坏点（含簇内邻居）一律不参考。
        # 能进入 refs 的位置都不在缺陷掩码上，其值从未被本函数修改，
        # 因此直接读原图即可（work 只用于写入替换值）。
        refs: list[tuple[int, int, int]] = []  # (dr, dc, value)
        for dr, dc in same_color_offsets(max_ring, kind):
            nr, nc = r + dr, c + dc
            if 0 <= nr < h and 0 <= nc < w and not defect_mask[nr, nc]:
                refs.append((dr, dc, int(image[nr, nc])))

        if len(refs) < min_references:
            records.append(
                RepairRecord(
                    r,
                    c,
                    sr,
                    sc,
                    color,
                    original,
                    None,
                    "insufficient_reference",
                    "retained",
                    len(refs),
                    (),
                    None,
                    edge_threshold,
                    f"有效同色参考 {len(refs)} < 要求 {min_references}，保留原值",
                )
            )
            continue

        # 按四条方向轴分组（同色位只可能落在这四条轴上）。
        groups: dict[str, list[tuple[tuple[int, int], int]]] = {
            "horizontal": [],
            "vertical": [],
            "diag_down": [],
            "diag_up": [],
        }
        general_pool: list[int] = []
        for dr, dc, val in refs:
            general_pool.append(val)
            # 方向键：该参考相对目标点位于哪一侧（同色位分量均为偶数，符号非 0 即 ±1）。
            groups[axis_of(dr, dc)].append(((_isign(dr), _isign(dc)), val))

        usable_axes: list[dict[str, object]] = []
        for axis_name, members in groups.items():
            sides = {s for s, _ in members}
            # 轴两侧都要有参考，才能度量“跨过目标点”的梯度。
            if len(members) < MIN_PER_AXIS or len(sides) < 2:
                continue
            side_vals: dict[tuple[int, int], list[int]] = {}
            for side_key, val in members:
                side_vals.setdefault(side_key, []).append(val)
            means = {s: float(np.mean(v)) for s, v in side_vals.items()}
            gradient = max(means.values()) - min(means.values())  # >= 0
            estimate = float(np.mean([v for _, v in members]))
            usable_axes.append(
                {
                    "axis": axis_name,
                    "gradient": gradient,
                    "estimate": estimate,
                    "n": len(members),
                }
            )

        safe_axes = [a for a in usable_axes if a["gradient"] <= edge_threshold]

        if safe_axes:
            chosen = safe_axes
            method = "axis_mean"
            status = "repaired"
            estimate = float(np.mean([a["estimate"] for a in chosen]))
            notes = "采用跨差低于阈值的方向轴均值"
        elif usable_axes:
            # 所有可度量的轴都跨过强边：宁可保留，不揉灰带。
            records.append(
                RepairRecord(
                    r,
                    c,
                    sr,
                    sc,
                    color,
                    original,
                    None,
                    "edge_no_safe_axis",
                    "retained",
                    len(refs),
                    tuple(str(a["axis"]) for a in usable_axes),
                    int(min(a["gradient"] for a in usable_axes)),
                    edge_threshold,
                    "所有方向轴跨差均超过边缘阈值，保留原值并记入未处理清单",
                )
            )
            continue
        elif len(refs) >= 2 * min_references:
            # 凑不出任何双侧轴（极端边角几何），但单侧参考足够多时，
            # 用全部同色参考的稳健均值——参考数门槛翻倍以体现置信度下降。
            chosen = []
            method = "flat_mean"
            status = "repaired"
            estimate = float(np.mean(general_pool))
            notes = "无完整方向轴，同色参考数量达到加倍门槛，回退为全参考均值"
        else:
            records.append(
                RepairRecord(
                    r,
                    c,
                    sr,
                    sc,
                    color,
                    original,
                    None,
                    "insufficient_reference",
                    "retained",
                    len(refs),
                    (),
                    None,
                    edge_threshold,
                    "无完整双侧方向轴且参考数未达加倍门槛，保留原值",
                )
            )
            continue

        replacement = _half_up_round(estimate, max_value)
        work[r, c] = replacement
        min_gradient = int(min(a["gradient"] for a in chosen)) if chosen else None
        records.append(
            RepairRecord(
                r,
                c,
                sr,
                sc,
                color,
                original,
                replacement,
                status,
                method,
                len(refs),
                tuple(sorted({str(a["axis"]) for a in chosen})) if chosen else (),
                min_gradient,
                edge_threshold,
                notes,
            )
        )

    return RepairResult(image=work, records=records)


def _isign(x: int) -> int:
    return (x > 0) - (x < 0)
