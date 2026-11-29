"""保护区掩膜与重叠裁决。

重叠规则（与 config.py 文档一致）：
  每个像素归属 priority 最大的保护区；priority 相同则配置列表中
  靠后的区域优先。重叠像素集合单独返回，供报告和未确信图使用。
"""

from __future__ import annotations

import numpy as np

from .config import Region
from .imageops import smooth


def rect_mask(shape: tuple[int, int], rect) -> np.ndarray:
    h, w = shape
    x, y, rw, rh = rect
    m = np.zeros((h, w), dtype=bool)
    m[y : y + rh, x : x + rw] = True
    return m


def label_map(regions: list[Region], shape: tuple[int, int]) -> np.ndarray:
    """每个像素的归属区域下标（regions 的索引），无归属为 -1。

    按 (priority, order) 升序涂刷，后刷的覆盖先刷的，
    因此最终每个像素归属 (priority, order) 最大的区域。
    """
    h, w = shape
    labels = np.full((h, w), -1, dtype=np.int32)
    order = sorted(range(len(regions)), key=lambda i: (regions[i].priority, regions[i].order))
    for idx in order:
        labels[rect_mask(shape, regions[idx].rect)] = idx
    return labels


def overlap_mask(regions: list[Region], shape: tuple[int, int]) -> np.ndarray:
    """被两个及以上保护区覆盖的像素。"""
    count = np.zeros(shape, dtype=np.int32)
    for r in regions:
        count += rect_mask(shape, r.rect)
    return count >= 2


def feathered_region_mask(shape: tuple[int, int], rect, feather: float) -> np.ndarray:
    """单个区域的羽化掩膜（0..1 浮点）。"""
    m = rect_mask(shape, rect).astype(np.float64)
    if feather > 0:
        m = smooth(m, feather)
        m = np.clip(m, 0.0, 1.0)
    return m


def keep_blend_order(regions: list[Region]) -> list[Region]:
    """keep 类区域按 (priority, order) 升序返回；混合时后者覆盖前者。"""
    keeps = [r for r in regions if r.is_keep]
    return sorted(keeps, key=lambda r: (r.priority, r.order))


def faint_mask(regions: list[Region], shape: tuple[int, int], feather: float) -> np.ndarray:
    """faint_line 区域的羽化掩膜（取各区域最大值）。"""
    out = np.zeros(shape, dtype=np.float64)
    for r in regions:
        if r.type == "faint_line":
            out = np.maximum(out, feathered_region_mask(shape, r.rect, feather))
    return out
