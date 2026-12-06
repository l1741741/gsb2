"""竖向偏差几何分析: 区分整体竖移与随位置变化的偏差。

只用 high/medium 置信点。判据:
* 对 dy 关于左眼位置 (lx, ly) 做稳健(去 10% 极端值)最小二乘平面拟合;
* 截距(画面中心处的竖向偏差)代表整体竖移;
* 平面斜率代表随位置变化的分量(地平线倾斜/梯形错位一类);
* 点数不足或空间分布太窄时不给整体结论, 只报原始点。
"""

from __future__ import annotations

from dataclasses import dataclass

from .imaging import Match

# 阈值(像素, 还原尺度)。
GLOBAL_OFFSET_MIN = 1.0      # |中心竖移| 超过它才判整体偏移
SPATIAL_SLOPE_MIN = 0.002    # 每像素 dy 变化率
SPATIAL_RANGE_MIN = 4.0      # 跨画面的总变化量超过它才判位置相关
MIN_POINTS_GLOBAL = 6        # 少于该数不判整体
MIN_X_BINS = 2               # 点至少分布在 2 个横向区段才允许谈"随位置变化"


def median(values: list[float]) -> float:
    s = sorted(values)
    n = len(s)
    if n == 0:
        return 0.0
    mid = n // 2
    return s[mid] if n % 2 else (s[mid - 1] + s[mid]) / 2.0


@dataclass
class VerticalVerdict:
    kind: str                 # ok / global_offset / spatial / mixed / inconclusive / no_measurement
    center_dy: float          # 画面中心处拟合竖移(像素)
    median_dy: float
    slope_x: float
    slope_y: float
    spatial_range: float      # 拟合面在点覆盖范围内的 dy 跨度
    n_points: int
    detail: str


def _trim(points: list[Match], frac: float = 0.1) -> list[Match]:
    """按 |dy - 中位数| 去掉两端 frac 比例的极端点。"""
    if len(points) < 8:
        return points
    med = median([m.dy for m in points])
    ordered = sorted(points, key=lambda m: abs(m.dy - med))
    keep = max(4, int(round(len(points) * (1.0 - 2 * frac))))
    return ordered[:keep]


def _fit_plane(points: list[Match]) -> tuple[float, float, float]:
    """最小二乘 dy = a*lx + b*ly + c, 返回 (a, b, c)。"""
    n = len(points)
    sx = sum(m.lx for m in points)
    sy = sum(m.ly for m in points)
    sxx = sum(m.lx * m.lx for m in points)
    sxy = sum(m.lx * m.ly for m in points)
    syy = sum(m.ly * m.ly for m in points)
    sz = sum(m.dy for m in points)
    sxz = sum(m.lx * m.dy for m in points)
    syz = sum(m.ly * m.dy for m in points)
    # 正规方程, 用中心化形式提升数值稳定性。
    mx, my = sx / n, sy / n
    sxx_c = sxx - sx * sx / n
    sxy_c = sxy - sx * sy / n
    syy_c = syy - sy * sy / n
    sxz_c = sxz - sx * sz / n
    syz_c = syz - sy * sz / n
    det = sxx_c * syy_c - sxy_c * sxy_c
    if abs(det) < 1e-9:
        return 0.0, 0.0, sz / n
    a = (sxz_c * syy_c - syz_c * sxy_c) / det
    b = (syz_c * sxx_c - sxz_c * sxy_c) / det
    c = sz / n - a * mx - b * my
    return a, b, c


def analyze_vertical(matches: list[Match],
                     width: int, height: int) -> VerticalVerdict:
    usable = [m for m in matches if m.confidence in ("high", "medium")]
    if len(usable) < MIN_POINTS_GLOBAL:
        return VerticalVerdict(
            kind="no_measurement",
            center_dy=float("nan"), median_dy=float("nan"),
            slope_x=0.0, slope_y=0.0, spatial_range=0.0,
            n_points=len(usable),
            detail=(f"仅 {len(usable)} 个可靠对应点(阈值 {MIN_POINTS_GLOBAL}),"
                    "弱纹理/遮挡区域已留空, 不做整体竖向判定"),
        )
    trimmed = _trim(usable)
    a, b, c = _fit_plane(trimmed)
    center_dy = a * width / 2.0 + b * height / 2.0 + c
    med_dy = median([m.dy for m in usable])

    xs = [m.lx for m in usable]
    x_span = max(xs) - min(xs)
    bins = {int(x / max(1.0, width / 4.0)) for x in xs}
    spatial_ok = len(bins) >= MIN_X_BINS and x_span >= width * 0.3

    # 拟合面在实际点覆盖范围内的 dy 跨度。
    predicted = [a * m.lx + b * m.ly + c for m in trimmed]
    spatial_range = max(predicted) - min(predicted)

    global_bad = abs(center_dy) >= GLOBAL_OFFSET_MIN
    spatial_bad = spatial_ok and (
        spatial_range >= SPATIAL_RANGE_MIN
        or (abs(a) >= SPATIAL_SLOPE_MIN and x_span * abs(a) >= SPATIAL_RANGE_MIN)
    )

    if global_bad and spatial_bad:
        kind = "mixed"
        detail = (f"整体竖移 {center_dy:+.2f}px, 同时存在随位置变化的竖向偏差"
                  f"(覆盖跨度 {spatial_range:.2f}px)")
    elif global_bad:
        kind = "global_offset"
        detail = f"整体竖向偏移 {center_dy:+.2f}px(右眼相对左眼), 近似平移"
    elif spatial_bad:
        kind = "spatial"
        detail = (f"竖移随画面位置变化(覆盖跨度 {spatial_range:.2f}px,"
                  f" 斜率 dx={a:+.5f}, dy={b:+.5f}), 非整体平移")
    else:
        kind = "ok"
        detail = f"竖向偏差在容差内(中心 {center_dy:+.2f}px, 跨度 {spatial_range:.2f}px)"

    if not spatial_ok:
        # 点分布太窄, 任何"随位置变化"结论都不可信; 仅保留整体判断。
        if kind in ("spatial", "mixed"):
            kind = "inconclusive"
            detail = ("可靠点横向分布不足, 无法判断位置相关偏差; "
                      f"中心竖移 {center_dy:+.2f}px 仅供参考")
    return VerticalVerdict(
        kind=kind, center_dy=center_dy, median_dy=med_dy,
        slope_x=a, slope_y=b, spatial_range=spatial_range,
        n_points=len(usable), detail=detail,
    )
