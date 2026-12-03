"""几何换算：显示坐标 <-> 编码坐标。

旋转约定：rotation 为逆时针角度（与 ffprobe 的 Display Matrix rotation 一致），
归一化到 {0, 90, 180, 270}。显示画面 = 编码帧逆时针旋转 rotation 度、
再按 SAR 做方形像素拉伸后的结果（SAR 始终作用于编码帧的水平轴）。
"""
from __future__ import annotations

import math
from fractions import Fraction


def round_half_up(x: float) -> int:
    """四舍五入（0.5 向上）。"""
    return int(math.floor(x + 0.5))


def floor_even(x: int) -> int:
    """向下取偶（朝 -inf），yuv420p 需要偶数尺寸。"""
    x = int(x)
    return x - (x % 2)


def display_size(coded_w: int, coded_h: int, sar: Fraction, rotation: int) -> tuple[int, int]:
    """编码尺寸 + SAR + 旋转 -> 显示尺寸（方形像素，四舍五入到整数）。"""
    s = float(sar)
    if rotation in (0, 180):
        return round_half_up(coded_w * s), coded_h
    if rotation in (90, 270):
        return coded_h, round_half_up(coded_w * s)
    raise ValueError(f"unsupported rotation: {rotation}")


def clamp_rect(x: int, y: int, w: int, h: int, fw: int, fh: int):
    """矩形与画面 (0,0,fw,fh) 求交集；无交集返回 None。"""
    x2, y2 = max(x, 0), max(y, 0)
    r, b = min(x + w, fw), min(y + h, fh)
    if r <= x2 or b <= y2:
        return None
    return x2, y2, r - x2, b - y2


def source_range(rotation: int, sar: Fraction, coded_w: int, coded_h: int,
                 dx: int, dy: int, dw: int, dh: int) -> tuple[float, float, float, float]:
    """显示坐标矩形 -> 编码像素范围 (cx, cy, cw, ch)，浮点未取整。

    物理模型：编码帧 W x H、SAR=s，先拉伸为 (W*s) x H 的方形像素画面，
    再逆时针旋转 rotation 度得到显示画面。此处为其逆变换。
    """
    s = float(sar)
    W, H = coded_w, coded_h
    if rotation == 0:
        return dx / s, dy, dw / s, dh
    if rotation == 180:
        return W - (dx + dw) / s, H - dy - dh, dw / s, dh
    if rotation == 90:
        # 显示 x <- 编码 y；显示 y <- 编码 x（反向）
        return W - (dy + dh) / s, dx, dh / s, dw
    if rotation == 270:
        return dy / s, H - dx - dw, dh / s, dw
    raise ValueError(f"unsupported rotation: {rotation}")
