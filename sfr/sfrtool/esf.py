"""亚像素边距离曲线 (ESF)。

把选框内每个像素按到拟合边的有符号距离投到 1/q 像素宽的采样箱
(q = bins_per_pixel), 取箱内均值/标准差/计数。
箱计数不足的边缘箱丢弃, 剩余连续区间即「有效采样范围」,
会原样写进报告, 便于复查重采样实际覆盖了边两侧多宽。
"""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np

from .config import MeasurementConfig


@dataclass(frozen=True)
class ESF:
    bin_centers: np.ndarray   # 各箱中心到边的有符号距离 (px), 升序
    mean: np.ndarray          # 箱内归一化强度均值
    std: np.ndarray           # 箱内标准差
    count: np.ndarray         # 箱内像素数
    valid_range_px: tuple[float, float]
    n_valid_bins: int


def build_esf(patch: np.ndarray,
              distances: np.ndarray,
              cfg: MeasurementConfig) -> ESF:
    q = cfg.bins_per_pixel
    d = distances.ravel()
    v = patch.ravel()

    # 箱边界对齐到 1/q 网格, 保证 0 距离落在某箱中心。
    # 用整数下标构造边界, 避免 np.arange 在长序列上的浮点步长累积误差。
    lo_k = int(np.floor(d.min() * q))
    hi_k = int(np.ceil(d.max() * q))
    edges = np.arange(lo_k, hi_k + 1, dtype=np.float64) / q
    idx = np.digitize(d, edges) - 1
    n_bins = edges.size - 1
    if n_bins <= 0:
        raise ValueError("距离范围不足以建立 ESF 采样箱")

    counts = np.zeros(n_bins, dtype=np.int64)
    sums = np.zeros(n_bins)
    sums_sq = np.zeros(n_bins)
    valid = (idx >= 0) & (idx < n_bins)
    np.add.at(counts, idx[valid], 1)
    np.add.at(sums, idx[valid], v[valid])
    np.add.at(sums_sq, idx[valid], v[valid] ** 2)

    with np.errstate(invalid="ignore", divide="ignore"):
        mean = sums / counts
        var = sums_sq / counts - mean ** 2
        std = np.sqrt(np.clip(var, 0.0, None))

    enough = counts >= cfg.min_bin_count
    if not enough.any():
        raise ValueError(
            f"没有任何采样箱达到最小计数 {cfg.min_bin_count}, 选框可能太小")
    # 取最长连续满箱区间: 斜边斜切选框边角时, 最外侧个别箱可能不足数,
    # 不能在第一个空箱处就把后面的有效数据全部截断。
    best_start = best_len = cur_start = cur_len = 0
    for i, ok in enumerate(enough):
        if ok:
            if cur_len == 0:
                cur_start = i
            cur_len += 1
            if cur_len > best_len:
                best_start, best_len = cur_start, cur_len
        else:
            cur_len = 0
    first, last = best_start, best_start + best_len
    centers = (edges[:-1] + edges[1:]) / 2.0
    esf = ESF(
        bin_centers=centers[first:last],
        mean=mean[first:last],
        std=std[first:last],
        count=counts[first:last],
        valid_range_px=(float(centers[first]), float(centers[last - 1])),
        n_valid_bins=last - first,
    )
    if esf.n_valid_bins < cfg.min_valid_bins:
        raise ValueError(
            f"有效采样箱仅 {esf.n_valid_bins} 个 (< {cfg.min_valid_bins}),"
            "选框在垂直边方向上太窄")
    return esf
