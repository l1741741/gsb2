"""按格坐标对任意颜色做三线性采样。

一致性约定（任务要求 2 的核心）：

* 输入颜色先映射到连续格坐标 ``u = (x - DOMAIN_MIN) / (DOMAIN_MAX - DOMAIN_MIN) * (N-1)``；
* 格点（``u`` 为整数）处权重为 0/1，采样结果严格等于该颜色格节点值；
* 格边上的点等价于沿该边的一维线性插值；
* 最外层（``u == 0`` 或 ``u == N-1``）走边界角点，``u == N-1`` 时取下格
  索引 ``N-2``、权重 1，因此与直接取最外层节点完全一致；
* 超出 DOMAIN 范围的颜色先统计，再按 ``clamp``（夹到最外层）/``mirror``
  （三角反射）/``repeat``（按域宽周期重复）决定落点。

批处理 :func:`apply_lut_rgb` 是无轨迹的快速路径；:func:`sample_pixel`
返回完整坐标轨迹，供 ``probe`` 命令与自检核对。两条路径共用同一套坐标/
插值数学。
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Dict, List, Optional, Sequence, Tuple

from . import DEFAULT_OOR_MODE, OOR_MODES
from .lut import LUT3D


class InterpError(ValueError):
    pass


def _check_mode(mode: str) -> str:
    if mode not in OOR_MODES:
        raise InterpError(f"未知越界处理方式 {mode!r}，可选: {', '.join(OOR_MODES)}")
    return mode


@dataclass
class CoordinateTrace:
    """单个通道的格坐标定位过程。"""

    channel: str            # 'R' / 'G' / 'B'
    value_in: float         # 进入该表时的归一化颜色
    u_raw: float            # 映射后的连续格坐标（未做越界处理）
    oor_side: Optional[str] # None / 'low' / 'high'（相对 DOMAIN）
    u_used: float           # 越界处理后实际用于插值的格坐标
    lower: int              # 下格索引 i0（0..N-2）
    frac: float             # 指向上格 i0+1 的权重（0..1；外层为 1）


def coordinate_trace(
    value: float,
    dmin: float,
    dmax: float,
    n: int,
    mode: str = DEFAULT_OOR_MODE,
    channel: str = "",
) -> CoordinateTrace:
    _check_mode(mode)
    span = dmax - dmin
    u_raw = (value - dmin) / span * (n - 1)

    if value < dmin:
        oor_side = "low"
    elif value > dmax:
        oor_side = "high"
    else:
        oor_side = None

    length = n - 1
    if mode == "clamp":
        u_used = min(length, max(0.0, u_raw))
    elif mode == "mirror":
        period = 2.0 * length
        m = u_raw % period
        if m > length:
            m = period - m
        u_used = m
    else:  # repeat：每经过一个 DOMAIN 跨度（= length 个格距）重复一次
        u_used = u_raw % length

    if u_used >= length:
        lower, frac = n - 2, 1.0
    elif u_used <= 0.0:
        lower, frac = 0, 0.0
    else:
        lower = math.floor(u_used)
        frac = u_used - lower
        if lower >= n - 1:  # 浮点保险
            lower, frac = n - 2, 1.0
    return CoordinateTrace(channel, value, u_raw, oor_side, u_used, lower, frac)


def _trilinear_arrays(
    lut: LUT3D,
    lr: int, fr: float,
    lg: int, fg: float,
    lb: int, fb: float,
) -> Tuple[float, float, float]:
    """给定三个通道的下格索引与权重，对 LUT 做三线性插值。"""
    n = lut.size
    r0, r1 = lr, lr + 1
    g0, g1 = lg, lg + 1
    b0, b1 = lb, lb + 1

    def idx(ir: int, ig: int, ib: int) -> int:
        return (ib * n + ig) * n + ir

    i000 = idx(r0, g0, b0)
    i100 = idx(r1, g0, b0)
    i010 = idx(r0, g1, b0)
    i110 = idx(r1, g1, b0)
    i001 = idx(r0, g0, b1)
    i101 = idx(r1, g0, b1)
    i011 = idx(r0, g1, b1)
    i111 = idx(r1, g1, b1)

    out = []
    for arr in (lut.r, lut.g, lut.b):
        c000, c100 = arr[i000], arr[i100]
        c010, c110 = arr[i010], arr[i110]
        c001, c101 = arr[i001], arr[i101]
        c011, c111 = arr[i011], arr[i111]
        # 沿 R
        x00 = c000 + (c100 - c000) * fr
        x10 = c010 + (c110 - c010) * fr
        x01 = c001 + (c101 - c001) * fr
        x11 = c011 + (c111 - c011) * fr
        # 沿 G
        y0 = x00 + (x10 - x00) * fg
        y1 = x01 + (x11 - x01) * fg
        # 沿 B
        out.append(y0 + (y1 - y0) * fb)
    return out[0], out[1], out[2]


@dataclass
class SampleTrace:
    """单个像素经过一张表的完整可读轨迹。"""

    value_in: Tuple[float, float, float]
    value_out: Tuple[float, float, float]
    mode: str
    coords: Tuple[CoordinateTrace, CoordinateTrace, CoordinateTrace]
    cell: Tuple[Tuple[int, int, int], Tuple[float, float, float]]  # 下格索引、权重
    corners: List[Tuple[float, float, float]] = field(default_factory=list)
    oor_pixel: bool = False


def sample_pixel(
    r: float,
    g: float,
    b: float,
    lut: LUT3D,
    mode: str = DEFAULT_OOR_MODE,
    *,
    with_corners: bool = True,
) -> SampleTrace:
    """采样任意一个 RGB 归一化颜色，返回输出与完整格位置轨迹。"""
    cr = coordinate_trace(r, lut.domain_min[0], lut.domain_max[0], lut.size, mode, "R")
    cg = coordinate_trace(g, lut.domain_min[1], lut.domain_max[1], lut.size, mode, "G")
    cb = coordinate_trace(b, lut.domain_min[2], lut.domain_max[2], lut.size, mode, "B")
    out = _trilinear_arrays(
        lut,
        cr.lower, cr.frac,
        cg.lower, cg.frac,
        cb.lower, cb.frac,
    )
    corners: List[Tuple[float, float, float]] = []
    if with_corners:
        n = lut.size
        for ib in (cb.lower, cb.lower + 1):
            for ig in (cg.lower, cg.lower + 1):
                for ir in (cr.lower, cr.lower + 1):
                    corners.append(lut.node_output(ir, ig, ib))
    oor = any(c.oor_side is not None for c in (cr, cg, cb))
    return SampleTrace(
        value_in=(r, g, b),
        value_out=out,
        mode=mode,
        coords=(cr, cg, cb),
        cell=((cr.lower, cg.lower, cb.lower), (cr.frac, cg.frac, cb.frac)),
        corners=corners,
        oor_pixel=oor,
    )


def empty_stats(lut: LUT3D, mode: str, pixel_count: int) -> Dict[str, object]:
    return {
        "lut_title": lut.title or "",
        "lut_source": lut.source or "",
        "size": lut.size,
        "mode": mode,
        "pixels": pixel_count,
        "oor_pixels": 0,
        "oor_channel_hits": 0,
        "oor": {
            "R": {"low": 0, "high": 0},
            "G": {"low": 0, "high": 0},
            "B": {"low": 0, "high": 0},
        },
    }


def apply_lut_rgb(
    rgb: Sequence[float],
    lut: LUT3D,
    mode: str = DEFAULT_OOR_MODE,
) -> Tuple[List[float], Dict[str, object]]:
    """对扁平 RGB float 序列（长度 3*N）批量应用一张表。

    返回新的 float 列表（不修改输入）与越界统计。热路径为纯 Python 紧循环，
    不构造轨迹对象；数学与 :func:`sample_pixel` 相同。
    """
    _check_mode(mode)
    if len(rgb) % 3 != 0:
        raise InterpError("rgb 序列长度必须是 3 的倍数")
    n = lut.size
    length = n - 1
    dm = lut.domain_min
    dM = lut.domain_max
    span = [dM[c] - dm[c] for c in range(3)]
    stats = empty_stats(lut, mode, len(rgb) // 3)
    oor_detail = stats["oor"]  # type: ignore[assignment]

    lr_arr, lg_arr, lb_arr = lut.r, lut.g, lut.b
    out: List[float] = [0.0] * len(rgb)

    for p in range(len(rgb) // 3):
        base = p * 3
        vals = (rgb[base], rgb[base + 1], rgb[base + 2])
        lowers = [0, 0, 0]
        fracs = [0.0, 0.0, 0.0]
        oor_this = False
        for c in range(3):
            v = vals[c]
            u_raw = (v - dm[c]) / span[c] * length
            if v < dm[c]:
                oor_detail["RGB"[c]]["low"] += 1  # type: ignore[index]
                stats["oor_channel_hits"] += 1  # type: ignore[operator]
                oor_this = True
            elif v > dM[c]:
                oor_detail["RGB"[c]]["high"] += 1  # type: ignore[index]
                stats["oor_channel_hits"] += 1  # type: ignore[operator]
                oor_this = True

            if mode == "clamp":
                u = length if u_raw > length else (0.0 if u_raw < 0.0 else u_raw)
            elif mode == "mirror":
                period = 2.0 * length
                m = u_raw % period
                u = period - m if m > length else m
            else:
                u = u_raw % length

            if u >= length:
                lowers[c] = n - 2
                fracs[c] = 1.0
            elif u <= 0.0:
                lowers[c] = 0
                fracs[c] = 0.0
            else:
                i0 = math.floor(u)
                lowers[c] = i0 if i0 < n - 1 else n - 2
                fracs[c] = u - i0
        if oor_this:
            stats["oor_pixels"] += 1  # type: ignore[operator]

        r0, g0, b0 = lowers
        fr, fg, fb = fracs
        r1, g1, b1 = r0 + 1, g0 + 1, b0 + 1

        i000 = (b0 * n + g0) * n + r0
        i100 = (b0 * n + g0) * n + r1
        i010 = (b0 * n + g1) * n + r0
        i110 = (b0 * n + g1) * n + r1
        i001 = (b1 * n + g0) * n + r0
        i101 = (b1 * n + g0) * n + r1
        i011 = (b1 * n + g1) * n + r0
        i111 = (b1 * n + g1) * n + r1

        for ch, arr in enumerate((lr_arr, lg_arr, lb_arr)):
            c000, c100 = arr[i000], arr[i100]
            c010, c110 = arr[i010], arr[i110]
            c001, c101 = arr[i001], arr[i101]
            c011, c111 = arr[i011], arr[i111]
            x00 = c000 + (c100 - c000) * fr
            x10 = c010 + (c110 - c010) * fr
            x01 = c001 + (c101 - c001) * fr
            x11 = c011 + (c111 - c011) * fr
            y0 = x00 + (x10 - x00) * fg
            y1 = x01 + (x11 - x01) * fg
            out[base + ch] = y0 + (y1 - y0) * fb

    return out, stats


def chain_apply(
    rgb: Sequence[float],
    luts: Sequence[LUT3D],
    mode: str = DEFAULT_OOR_MODE,
) -> Tuple[List[float], List[Dict[str, object]]]:
    """顺序串接多张表：前一张的 float 输出直接作为后一张输入，中途不量化。"""
    cur = list(rgb)
    reports: List[Dict[str, object]] = []
    for lut in luts:
        cur, stats = apply_lut_rgb(cur, lut, mode)
        reports.append(stats)
    return cur, reports
