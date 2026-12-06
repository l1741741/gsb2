"""选框几何、边方向判定与亚像素边拟合。

坐标约定: 数组下标 (行 r, 列 c), 即 (y, x); 选框裁出的 patch 从 (0,0) 起算。

拟合方法 (ISO 12233 斜边法的常规做法):
  1. 用两个方向的梯度能量判断边是近垂直还是近水平;
  2. 沿垂直于边的方向逐行(列)求一阶差分, 在最大差分附近取 4 个差分点,
     用差分绝对值做质心, 得到亚像素边位置;
  3. 对逐行(列)位置做最小二乘直线拟合, 报告斜率、与坐标轴夹角和 R^2。
"""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np

from .config import MeasurementConfig
from .io import ROI


@dataclass(frozen=True)
class EdgeFit:
    orientation: str          # "vertical" (近垂直) / "horizontal" (近水平)
    intercept: float          # vertical: x = intercept + slope*y ; horizontal: y = intercept + slope*x
    slope: float
    angle_deg: float          # 与最近坐标轴的夹角, 度数, 恒非负
    r2: float
    positions: np.ndarray     # 各有效行(列)的亚像素边位置
    line_coords: np.ndarray   # 与 positions 对齐的行号(vertical)或列号(horizontal)
    edge_length_px: float     # 沿边方向的拟合线段长度 (像素)
    used_fraction: float      # 参与拟合的行(列)占比


class GeometryError(ValueError):
    """选框或边几何不满足测量条件。"""


def extract_patch(norm: np.ndarray, roi: ROI, cfg: MeasurementConfig) -> np.ndarray:
    """按选框裁剪, 同时做边界与尺寸检查。"""
    h, w = norm.shape
    if roi.width < cfg.min_roi_size or roi.height < cfg.min_roi_size:
        raise GeometryError(
            f"{roi.id}: 选框过小 ({roi.width}x{roi.height}), "
            f"宽高均需 >= {cfg.min_roi_size} px")
    if roi.x < 0 or roi.y < 0 or roi.x + roi.width > w or roi.y + roi.height > h:
        raise GeometryError(
            f"{roi.id}: 选框超出图像边界 (图像 {w}x{h}, "
            f"选框 x={roi.x} y={roi.y} w={roi.width} h={roi.height})")
    return norm[roi.y:roi.y + roi.height, roi.x:roi.x + roi.width].copy()


def _subpixel_positions(lines: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """对每条一维采样线做差分质心定位。

    lines 形状 (n, m): n 条线, 每条 m 个像素。
    返回 (位置数组, 线编号数组, 各线最大差分绝对值);
    差分 v[j] 位于像素 j 与 j+1 之间, 坐标记为 j+0.5。
    """
    n, m = lines.shape
    diffs = np.diff(lines, axis=1)
    abs_d = np.abs(diffs)
    peaks = np.max(abs_d, axis=1)
    peak_idx = np.argmax(abs_d, axis=1)

    pos = np.full(n, np.nan)
    for i in range(n):
        k = peak_idx[i]
        if peaks[i] <= 0.0:
            continue
        # 峰值差分前后各取两个点 (共 4 个), 边界处自然截断, 至少保留 3 个。
        lo = max(0, k - 1)
        hi = min(m - 2, k + 2)
        if hi - lo + 1 < 3:
            continue
        idx = np.arange(lo, hi + 1)
        weights = abs_d[i, lo:hi + 1]
        pos[i] = np.sum((idx + 0.5) * weights) / np.sum(weights)
    return pos, np.arange(n), peaks


def _linear_fit(t: np.ndarray, p: np.ndarray) -> tuple[float, float, float]:
    """最小二乘 p = a + b*t, 返回 (截距 a, 斜率 b, 决定系数 R^2)。"""
    b, a = np.polyfit(t, p, 1)
    pred = a + b * t
    ss_res = float(np.sum((p - pred) ** 2))
    ss_tot = float(np.sum((p - np.mean(p)) ** 2))
    r2 = 1.0 - ss_res / ss_tot if ss_tot > 0.0 else 0.0
    return float(a), float(b), r2


def fit_edge(patch: np.ndarray, cfg: MeasurementConfig) -> EdgeFit:
    """判定方向并拟合斜边。"""
    h, w = patch.shape
    # 用平均梯度而非总和: 选框宽高不等时总和会被较长方向天然放大。
    # 语义: gx 强 = 强度主要沿 x 变化 = 边法向沿 x = 边本身近垂直;
    #       gy 强 = 强度主要沿 y 变化 = 边法向沿 y = 边本身近水平。
    gx = np.mean(np.abs(np.diff(patch, axis=1)))
    gy = np.mean(np.abs(np.diff(patch, axis=0)))
    if gx == 0.0 and gy == 0.0:
        raise GeometryError("选框内没有任何强度变化, 找不到边")
    if gx >= gy:
        orientation = "vertical"
        lines = patch                 # 逐行 (固定 y, 沿 x) 定位
        n, m = h, w
    else:
        orientation = "horizontal"
        lines = patch.T               # 逐列 (固定 x, 沿 y) 定位
        n, m = w, h

    pos, line_idx, peaks = _subpixel_positions(lines)
    finite = np.isfinite(pos)
    # 峰值过弱的线多半是边没有贯穿到的行(列), 不参与拟合。
    if finite.any():
        thr = 0.25 * np.median(peaks[finite])
        usable = finite & (peaks >= max(thr, np.finfo(float).tiny))
    else:
        usable = finite
    if usable.sum() < 6:
        raise GeometryError("能定位到亚像素边的采样线不足 6 条, 边可能未贯穿选框")

    t = line_idx[usable].astype(np.float64)
    p = pos[usable]
    intercept, slope, r2 = _linear_fit(t, p)
    angle = float(np.degrees(np.arctan(abs(slope))))

    if angle > cfg.max_edge_angle_deg:
        raise GeometryError(
            f"边与坐标轴夹角 {angle:.2f}° 超过上限 {cfg.max_edge_angle_deg}°,"
            "请改标更接近水平/垂直的斜边")
    if r2 < cfg.min_fit_r2:
        raise GeometryError(
            f"亚像素边位置直线拟合 R^2={r2:.3f} 低于 {cfg.min_fit_r2}, "
            "边可能弯曲或框内结构复杂")

    span = float(t[-1] - t[0]) if len(t) > 1 else 1.0
    edge_length = float(np.hypot(span, abs(slope) * span)) if len(t) > 1 else 1.0
    if edge_length < cfg.min_edge_length_px:
        raise GeometryError(
            f"有效边长 {edge_length:.1f} px 短于下限 {cfg.min_edge_length_px} px")

    return EdgeFit(
        orientation=orientation,
        intercept=intercept,
        slope=slope,
        angle_deg=angle,
        r2=r2,
        positions=p,
        line_coords=t,
        edge_length_px=edge_length,
        used_fraction=float(usable.sum()) / n,
    )


def signed_distances(patch: np.ndarray, fit: EdgeFit) -> np.ndarray:
    """每个像素到拟合边的有符号垂直距离 (单位: 像素)。

    vertical:   边 x = a + b*y, 距离 d = x - (a + b*y)
    horizontal: 边 y = a + b*x, 距离 d = y - (a + b*x)
    """
    h, w = patch.shape
    if fit.orientation == "vertical":
        ys = np.arange(h, dtype=np.float64)[:, None]
        xs = np.arange(w, dtype=np.float64)[None, :]
        return xs - (fit.intercept + fit.slope * ys)
    xs = np.arange(w, dtype=np.float64)[None, :]
    ys = np.arange(h, dtype=np.float64)[:, None]
    return ys - (fit.intercept + fit.slope * xs)
