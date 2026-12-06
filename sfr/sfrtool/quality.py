"""可测性检查: 对比不足 / 严重饱和 / 框内两条可比强度的边。

检查不直接抛异常, 而是返回原因列表; 调用方把所有原因汇总到报告里,
便于复查为什么某块选区被标成不可测。
"""

from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np

from .config import MeasurementConfig


@dataclass
class SideStats:
    name: str                 # "dark" / "light"
    n_pixels: int
    median: float             # 归一化中位数
    mean: float
    std: float                # 总体标准差
    saturated_fraction: float # 触顶(亮侧)或触底(暗侧)像素占比


@dataclass
class QualityResult:
    dark: SideStats | None = None
    light: SideStats | None = None
    contrast: float = 0.0
    reasons: list[str] = field(default_factory=list)
    # 双条边检查的梯度投影曲线, 留给报告/复查使用
    gradient_profile: np.ndarray | None = None
    gradient_bin_centers: np.ndarray | None = None


def _one_side(name: str, vals: np.ndarray, cfg: MeasurementConfig) -> SideStats:
    if name == "light":
        sat = float(np.mean(vals >= cfg.saturation_level))
    else:
        sat = float(np.mean(vals <= 1.0 - cfg.saturation_level))
    return SideStats(
        name=name,
        n_pixels=int(vals.size),
        median=float(np.median(vals)),
        mean=float(np.mean(vals)),
        std=float(np.std(vals)),
        saturated_fraction=sat,
    )


def check_quality(patch: np.ndarray,
                  distances: np.ndarray,
                  cfg: MeasurementConfig) -> QualityResult:
    res = QualityResult()

    # 距离边 2 px 以内的像素属于过渡带, 不计入两侧统计。
    neg = patch[(distances < -2.0)]
    pos = patch[(distances > 2.0)]
    if neg.size < 4 or pos.size < 4:
        res.reasons.append("选框在边的任一侧不足 2px 采样宽度, 无法统计明暗两侧")
        return res

    if np.median(neg) <= np.median(pos):
        dark_vals, light_vals = neg, pos
    else:
        dark_vals, light_vals = pos, neg
    res.dark = _one_side("dark", dark_vals, cfg)
    res.light = _one_side("light", light_vals, cfg)
    res.contrast = res.light.median - res.dark.median

    if res.contrast < cfg.min_contrast:
        res.reasons.append(
            f"对比不足: 两侧中位数差 {res.contrast:.4f} < {cfg.min_contrast}")

    sat_frac = max(res.dark.saturated_fraction, res.light.saturated_fraction)
    if sat_frac > cfg.max_saturation_fraction:
        res.reasons.append(
            f"严重饱和: 触顶/触底像素占比 {sat_frac:.3f} "
            f"> {cfg.max_saturation_fraction}")

    # 两侧噪声水平异常 (例如选框压到了纹理), 且对比度不足以压住噪声。
    rel_std = max(res.dark.std, res.light.std)
    if rel_std > cfg.max_side_relative_std and res.contrast < 0.5:
        res.reasons.append(
            f"两侧平坦度异常: 最大相对标准差 {rel_std:.4f} "
            f"> {cfg.max_side_relative_std} 且对比度偏低")

    profile, centers = _gradient_profile(patch, distances)
    res.gradient_profile = profile
    res.gradient_bin_centers = centers
    if _has_double_edge(profile, cfg):
        res.reasons.append(
            "框内检出两条可比强度的边 (梯度投影存在两个高度接近的峰)")
    return res


def _gradient_profile(patch: np.ndarray,
                      distances: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """把梯度幅值按到边距离投影成 1px 宽的一维曲线。

    单条斜边只会在距离 0 附近产生一个峰; 框内若还有第二条平行边,
    会在另一距离处再出现一个峰。
    """
    gy, gx = np.gradient(patch)
    mag = np.hypot(gx, gy)
    dmin = float(np.floor(distances.min()))
    dmax = float(np.ceil(distances.max()))
    edges = np.arange(dmin, dmax + 1.0, 1.0)
    idx = np.digitize(distances, edges) - 1
    profile = np.full(edges.size - 1, np.nan)
    counts = np.zeros(edges.size - 1, dtype=np.int64)
    sums = np.zeros(edges.size - 1)
    flat_idx = idx.ravel()
    flat_mag = mag.ravel()
    valid = (flat_idx >= 0) & (flat_idx < sums.size)
    np.add.at(counts, flat_idx[valid], 1)
    np.add.at(sums, flat_idx[valid], flat_mag[valid])
    ok = counts >= 3
    profile[ok] = sums[ok] / counts[ok]
    centers = edges[:-1] + 0.5
    return profile, centers


def _has_double_edge(profile: np.ndarray, cfg: MeasurementConfig) -> bool:
    vals = profile.copy()
    if np.all(~np.isfinite(vals)):
        return False
    vals[~np.isfinite(vals)] = 0.0
    if vals.max() <= 0.0:
        return False

    # 局部极大值 (端点不算)。
    peaks = []
    for i in range(1, vals.size - 1):
        if vals[i] >= vals[i - 1] and vals[i] > vals[i + 1]:
            peaks.append(i)
    if not peaks:
        return False
    main_i = max(peaks, key=lambda i: vals[i])
    main_h = vals[main_i]
    for i in peaks:
        if i == main_i:
            continue
        if vals[i] / main_h < cfg.double_edge_peak_ratio:
            continue
        if abs(i - main_i) < cfg.double_edge_min_separation_px:
            continue
        return True
    return False
