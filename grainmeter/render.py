"""可视化渲染：彩色标签图 + 原图叠加边界/种子/标签号/比例尺（纯标准库）。"""

from __future__ import annotations

import colorsys
import math
from typing import Dict, List, Optional, Sequence, Tuple

from .font5x7 import draw_text, text_width
from .pngcodec import write_rgb8
from .geom import boundary_pixels
from .metrics import Calibration, RegionStat

RGB = bytearray


def hsv_color(label_id: int) -> Tuple[int, int, int]:
    """按标签号生成稳定、区分度高的颜色（黄金角色相散布）。"""
    hue = (label_id * 0.6180339887498949) % 1.0
    r, g, b = colorsys.hsv_to_rgb(hue, 0.62, 0.92)
    return int(r * 255), int(g * 255), int(b * 255)


def _put(buf: bytearray, w: int, h: int, x: int, y: int, color: Tuple[int, int, int]) -> None:
    if 0 <= x < w and 0 <= y < h:
        i = (y * w + x) * 3
        buf[i] = color[0]
        buf[i + 1] = color[1]
        buf[i + 2] = color[2]


def _blend_put(buf: bytearray, w: int, h: int, x: int, y: int,
               color: Tuple[int, int, int], alpha: float = 1.0) -> None:
    if not (0 <= x < w and 0 <= y < h):
        return
    i = (y * w + x) * 3
    if alpha >= 1.0:
        buf[i], buf[i + 1], buf[i + 2] = color
    else:
        buf[i] = int(buf[i] * (1 - alpha) + color[0] * alpha)
        buf[i + 1] = int(buf[i + 1] * (1 - alpha) + color[1] * alpha)
        buf[i + 2] = int(buf[i + 2] * (1 - alpha) + color[2] * alpha)


def draw_line(buf: bytearray, w: int, h: int, x0: int, y0: int, x1: int, y1: int,
              color: Tuple[int, int, int], thick: int = 1) -> None:
    """Bresenham 直线，thick 为线宽（方形笔刷）。"""
    dx = abs(x1 - x0)
    dy = -abs(y1 - y0)
    sx = 1 if x0 < x1 else -1
    sy = 1 if y0 < y1 else -1
    err = dx + dy
    while True:
        for oy in range(thick):
            for ox in range(thick):
                _put(buf, w, h, x0 + ox - thick // 2, y0 + oy - thick // 2, color)
        if x0 == x1 and y0 == y1:
            break
        e2 = 2 * err
        if e2 >= dy:
            err += dy
            x0 += sx
        if e2 <= dx:
            err += dx
            y0 += sy


def draw_circle(buf: bytearray, w: int, h: int, cx: int, cy: int, r: int,
                color: Tuple[int, int, int], fill: bool = False, thick: int = 1) -> None:
    if fill:
        r2 = r * r
        for y in range(cy - r, cy + r + 1):
            for x in range(cx - r, cx + r + 1):
                if (x - cx) ** 2 + (y - cy) ** 2 <= r2:
                    _put(buf, w, h, x, y, color)
        return
    # 中点画圆
    x, y = r, 0
    err = 0
    while x >= y:
        for px, py in ((cx + x, cy + y), (cx + y, cy + x), (cx - y, cy + x),
                       (cx - x, cy + y), (cx - x, cy - y), (cx - y, cy - x),
                       (cx + y, cy - x), (cx + x, cy - y)):
            for oy in range(thick):
                for ox in range(thick):
                    _put(buf, w, h, px + ox - thick // 2, py + oy - thick // 2, color)
        y += 1
        err += 2 * y
        if err > 0:
            x -= 1
            err -= 2 * x


def draw_cross(buf: bytearray, w: int, h: int, cx: int, cy: int, r: int,
               color: Tuple[int, int, int], thick: int = 1) -> None:
    draw_line(buf, w, h, cx - r, cy - r, cx + r, cy + r, color, thick)
    draw_line(buf, w, h, cx - r, cy + r, cx + r, cy - r, color, thick)


def draw_halo_text(buf: bytearray, w: int, h: int, x: int, y: int, text: str,
                    color: Tuple[int, int, int], scale: int = 1,
                    halo: Tuple[int, int, int] = (255, 255, 255)) -> None:
    """先画 8 方向白晕再画正文，保证在任意灰度背景/标记上可读。"""
    for dx in (-scale, 0, scale):
        for dy in (-scale, 0, scale):
            if dx == 0 and dy == 0:
                continue
            draw_text(buf, w, h, x + dx, y + dy, text, halo, scale)
    draw_text(buf, w, h, x, y, text, color, scale)


def render_labels_color(label_map: Sequence[int], w: int, h: int, path: str,
                        pending_labels: Optional[set] = None) -> None:
    """彩色标签预览：背景白，已分配标签按稳定配色，待确认标签用斜纹橙。"""
    pending_labels = pending_labels or set()
    buf = bytearray(w * h * 3)
    for p, lab in enumerate(label_map):
        i = p * 3
        if lab == 0:
            buf[i:i + 3] = bytes((255, 255, 255))
        elif lab in pending_labels:
            x = p % w
            y = p // w
            # 45° 斜纹：橙/浅橙交替
            if (x + y) % 6 < 3:
                buf[i:i + 3] = bytes((255, 152, 0))
            else:
                buf[i:i + 3] = bytes((255, 214, 165))
        else:
            buf[i:i + 3] = bytes(hsv_color(lab))
    write_rgb8(path, w, h, buf, text={"grainmeter": "labels-color"})


def render_boundaries_overlay(gray: Sequence[int], w: int, h: int,
                              label_map: Sequence[int],
                              stats: Dict[int, RegionStat],
                              seeds: Sequence,
                              cal: Calibration,
                              path: str,
                              pending_labels: Optional[set] = None) -> None:
    """在灰度原图上绘制：外轮廓(绿)、内部分裂边界(红)、种子标记、标签号、比例尺。"""
    pending_labels = pending_labels or set()
    buf = bytearray(w * h * 3)
    for p, g in enumerate(gray):
        i = p * 3
        buf[i] = g
        buf[i + 1] = g
        buf[i + 2] = g

    internal, outer = boundary_pixels(label_map, w, h)
    green = (0, 200, 90)
    red = (255, 48, 48)
    for p in range(w * h):
        i = p * 3
        if outer[p]:
            buf[i], buf[i + 1], buf[i + 2] = green
        if internal[p]:
            buf[i], buf[i + 1], buf[i + 2] = red

    scale = 2 if min(w, h) >= 320 else 1

    # 种子标记先画（标签号最后画，保证引用编号始终可读）
    blue = (30, 90, 255)
    yellow = (255, 205, 0)
    magenta = (255, 0, 220)
    for s in seeds:
        if s.px is None or s.py is None:
            continue
        sx, sy = s.px, s.py
        if s.status == "used":
            if s.source == "manual":
                draw_circle(buf, w, h, sx, sy, 5, (255, 255, 255), fill=False, thick=2)
                draw_cross(buf, w, h, sx, sy, 5, blue, thick=2)
            else:
                draw_circle(buf, w, h, sx, sy, 4, (0, 0, 0), fill=True)
                draw_circle(buf, w, h, sx, sy, 3, yellow, fill=True)
        elif s.status in ("duplicate", "on_background"):
            draw_cross(buf, w, h, sx, sy, 6, magenta, thick=2)
        # out_of_bounds 无像素可画

    # 标签号：质心水平居中、整体上移避开种子标记；白晕黑字（待确认加 '?' 前缀）
    for lab, st in stats.items():
        cx, cy = int(round(st.cx_px)), int(round(st.cy_px))
        txt = (f"?{lab}" if lab in pending_labels else str(lab))
        tw = text_width(txt, scale)
        tx = cx - tw // 2
        ty = cy - 8 - 7 * scale  # 文字底边约在质心上方 8px
        draw_halo_text(buf, w, h, tx, ty, txt, (0, 0, 0), scale)

    # 比例尺（按标定选“好看”的长度）
    if cal.unit not in ("px", "pixel", "像素") and cal.length_per_pixel > 0:
        target_px = min(w * 0.22, 160)
        target_units = target_px * cal.length_per_pixel
        nice = _nice_number(target_units)
        bar_px = max(1, int(round(nice / cal.length_per_pixel)))
        bx, by = 12, h - 18
        draw_line(buf, w, h, bx, by, bx + bar_px, by, (0, 0, 0), thick=3)
        draw_line(buf, w, h, bx, by, bx + bar_px, by, (255, 255, 255), thick=1)
        label = f"{_fmt_num(nice)} {cal.unit}"
        draw_halo_text(buf, w, h, bx, by - 12 * scale - 2, label, (0, 0, 0), scale)

    write_rgb8(path, w, h, buf, text={"grainmeter": "boundaries-overlay"})


def _nice_number(v: float) -> float:
    if v <= 0:
        return 1.0
    exp = math.floor(math.log10(v))
    base = 10 ** exp
    f = v / base
    if f < 1.5:
        nf = 1.0
    elif f < 3.5:
        nf = 2.0
    elif f < 7.5:
        nf = 5.0
    else:
        nf = 10.0
    return nf * base


def _fmt_num(v: float) -> str:
    if abs(v - round(v)) < 1e-9:
        return str(int(round(v)))
    return f"{v:g}"
