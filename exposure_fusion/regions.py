"""运动区域与无可靠曝光区域检测。

纯 numpy 实现二值形态学、连通域与羽化，不依赖 scipy。
"""

from __future__ import annotations

from collections import deque

import numpy as np


# ---------------------------------------------------------------- 形态学工具

def _shift(mask: np.ndarray, dy: int, dx: int) -> np.ndarray:
    """平移二值图，越界补 False。"""
    out = np.zeros_like(mask)
    h, w = mask.shape
    ys0, ys1 = max(0, dy), min(h, h + dy)
    xs0, xs1 = max(0, dx), min(w, w + dx)
    yd0, yd1 = max(0, -dy), min(h, h - dy)
    xd0, xd1 = max(0, -dx), min(w, w - dx)
    out[yd0:yd1, xd0:xd1] = mask[ys0:ys1, xs0:xs1]
    return out


def dilate(mask: np.ndarray, radius: int) -> np.ndarray:
    """方形结构元膨胀，radius 为像素半径。"""
    out = mask.copy()
    for dy in range(-radius, radius + 1):
        for dx in range(-radius, radius + 1):
            if dy == 0 and dx == 0:
                continue
            out |= _shift(mask, dy, dx)
    return out


def erode(mask: np.ndarray, radius: int) -> np.ndarray:
    """方形结构元腐蚀。"""
    out = mask.copy()
    for dy in range(-radius, radius + 1):
        for dx in range(-radius, radius + 1):
            if dy == 0 and dx == 0:
                continue
            out &= _shift(mask, dy, dx)
    return out


def _box_blur_integral(x: np.ndarray, k: int) -> np.ndarray:
    pad = k // 2
    padded = np.pad(x, ((pad, pad), (pad, pad)), mode="edge")
    integral = np.pad(padded, ((1, 0), (1, 0)), mode="constant").cumsum(0).cumsum(1)
    h, w = x.shape
    total = (
        integral[k : k + h, k : k + w]
        - integral[0:h, k : k + w]
        - integral[k : k + h, 0:w]
        + integral[0:h, 0:w]
    )
    return total / (k * k)


def feather(mask: np.ndarray, radius: int) -> np.ndarray:
    """二值掩膜软化为 0..1 的 alpha，边缘 radius 像素内线性过渡。"""
    if radius <= 0:
        return mask.astype(np.float64)
    return _box_blur_integral(mask.astype(np.float64), 2 * radius + 1)


def connected_components(mask: np.ndarray) -> tuple[np.ndarray, list[tuple[int, int, int, int, int]]]:
    """4 邻接连通域标注（BFS）。

    返回 (label 图, 组件清单)，组件为 (label, 面积, y0, x0, y1, x1)，
    其中边界为半开区间 [y0, y1) x [x0, x1)。
    """
    h, w = mask.shape
    labels = np.zeros((h, w), dtype=np.int32)
    components: list[tuple[int, int, int, int, int]] = []
    next_label = 0
    for sy in range(h):
        for sx in range(w):
            if mask[sy, sx] and labels[sy, sx] == 0:
                next_label += 1
                label = next_label
                q = deque([(sy, sx)])
                labels[sy, sx] = label
                area = 0
                y0 = y1 = sy
                x0 = x1 = sx
                while q:
                    y, x = q.popleft()
                    area += 1
                    if y < y0:
                        y0 = y
                    if y >= y1:
                        y1 = y + 1
                    if x < x0:
                        x0 = x
                    if x >= x1:
                        x1 = x + 1
                    for ny, nx in ((y - 1, x), (y + 1, x), (y, x - 1), (y, x + 1)):
                        if 0 <= ny < h and 0 <= nx < w and mask[ny, nx] and labels[ny, nx] == 0:
                            labels[ny, nx] = label
                            q.append((ny, nx))
                components.append((label, area, y0, x0, y1, x1))
    return labels, components


# ---------------------------------------------------------------- 运动检测

def detect_motion(
    irradiance_a: np.ndarray,
    irradiance_b: np.ndarray,
    reliable_a: np.ndarray,
    reliable_b: np.ndarray,
    *,
    diff_threshold: float = 0.06,
    min_component_area: int = 64,
    dilate_radius: int = 6,
    feather_radius: int = 5,
) -> np.ndarray:
    """检测曝光补偿后仍明显不一致的局部，返回 0..1 的运动 alpha。

    1. 仅在两张都可靠的通道上比较辐照度（截断通道没有比较意义）；
    2. 通道差异取均值，鲁棒阈值二值化（阈值按中位差异自适应上浮）；
    3. 连通域去除小噪点，膨胀覆盖物体新旧位置之间的空隙，羽化边缘。
    """
    both = reliable_a & reliable_b
    channel_diff = np.abs(irradiance_a - irradiance_b)
    n_both = np.maximum(both.sum(axis=2), 1)
    diff = (channel_diff * both).sum(axis=2) / n_both
    comparable = both.any(axis=2)

    if comparable.any():
        vals = diff[comparable]
        med = float(np.median(vals))
        # MAD 鲁棒估计静态噪声尺度：少量运动离群点不会抬高估计值。
        # 1.4826 把 MAD 换算到正态分布的标准差尺度。
        mad = float(np.median(np.abs(vals - med))) * 1.4826
    else:
        med = mad = 0.0
    # 阈值 = 固定下限与“中位数 + 6 倍噪声尺度”取较大者，
    # 真实运动的差异通常是噪声尺度的几十倍
    threshold = max(diff_threshold, med + 6.0 * mad)
    candidate = comparable & (diff > threshold)

    # 先腐蚀 1 像素去掉单像素毛刺，再做连通域筛选
    candidate = erode(candidate, 1)
    labels, comps = connected_components(candidate)
    keep = np.zeros_like(candidate)
    for label, area, *_ in comps:
        if area >= min_component_area:
            keep |= labels == label

    keep = dilate(keep, dilate_radius)
    alpha = feather(keep, feather_radius)
    return alpha.astype(np.float64)


# ---------------------------------------------------------------- 无可靠区

def unreliable_regions(
    reliable_a: np.ndarray,
    high_a: np.ndarray,
    shadow_a: np.ndarray,
    reliable_b: np.ndarray,
    high_b: np.ndarray,
    shadow_b: np.ndarray,
    *,
    min_component_area: int = 16,
    close_radius: int = 4,
) -> tuple[np.ndarray, np.ndarray]:
    """逐像素判定两张图都不可靠的区域。

    返回 (high_mask, shadow_mask)，均为 (H, W) bool：
      high_mask   两图都无可靠信息、且以高光截断为主导的区域
      shadow_mask 两图都无可靠信息、且以暗部噪声底为主导的区域

    判定按“任一通道在两张图中都不可靠”取像素，并先做闭运算，
    把噪声造成的碎片合并成完整区域，再用连通域内多数通道的
    截断方向给整个区域定性（高/低截断同时出现时高光优先）。
    """
    # 无可靠像素：逐通道看，两张图在该通道都拿不到可靠信号。
    # 包含两种情形：两张都跌入噪声底；或一张噪声底、另一张高光截断
    # （长/短曝光差很大时，暗场景常见“一张噪声底、另一张仍不可靠”）。
    chan_neither = ~(reliable_a | reliable_b)               # 两边都不可靠
    chan_shadow_dominant = shadow_a | shadow_b              # 至少一边噪声底
    chan_high_dominant = high_a | high_b                    # 至少一边高光截断
    neither_reliable = chan_neither.any(axis=2)
    both_shadow_chan = chan_neither & chan_shadow_dominant & ~chan_high_dominant
    both_high_chan = chan_neither & chan_high_dominant
    # 闭运算：先膨胀后腐蚀，弥合噪声缺口
    closed = erode(dilate(neither_reliable, close_radius), close_radius)

    both_high = both_high_chan.any(axis=2)
    both_shadow = both_shadow_chan.any(axis=2)

    labels, comps = connected_components(closed)
    high_mask = np.zeros_like(closed)
    shadow_mask = np.zeros_like(closed)
    for label, area, *_ in comps:
        if area < min_component_area:
            continue
        comp = labels == label
        n_high = int((both_high & comp).sum())
        n_shadow = int((both_shadow & comp).sum())
        # 高光优先：产品图里高光截断更值得修图师优先处理
        if n_high >= n_shadow:
            high_mask |= comp
        else:
            shadow_mask |= comp
    return high_mask, shadow_mask
