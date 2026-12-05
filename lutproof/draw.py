"""零依赖位图绘图：RGB 画布、基础图元、文本与 alpha 合成。

比较图是 8 位 RGB PNG（预览用途）；产品图的半透明像素在这里按
source-over 正确合成到棋盘/纯色底上——alpha=0 的像素只显示背景，
绝不会把其 RGB（可能是导出残留的杂色）画进预览。
"""
from __future__ import annotations

from typing import List, Optional, Sequence, Tuple

from . import pngcodec
from .font5x7 import draw_text, draw_text_on, text_width

RGB = Tuple[int, int, int]

CHECKER_LIGHT: RGB = (255, 255, 255)
CHECKER_DARK: RGB = (205, 205, 205)
BG_GRAY: RGB = (128, 128, 128)


def checker_color(x: int, y: int, cell: int = 8) -> RGB:
    return CHECKER_LIGHT if ((x // cell + y // cell) & 1) == 0 else CHECKER_DARK


def backdrop_color(x: int, y: int, bg: str, checker_cell: int = 8) -> RGB:
    if bg == "white":
        return (255, 255, 255)
    if bg == "black":
        return (0, 0, 0)
    if bg == "gray":
        return BG_GRAY
    return checker_color(x, y, checker_cell)


class Canvas:
    """紧凑 RGB 字节画布。"""

    def __init__(self, width: int, height: int, background: RGB = (245, 245, 245)):
        self.width = width
        self.height = height
        self.buf = bytearray(width * height * 3)
        br, bg, bb = background
        for i in range(0, len(self.buf), 3):
            self.buf[i] = br
            self.buf[i + 1] = bg
            self.buf[i + 2] = bb

    def set_px(self, x: int, y: int, color: RGB) -> None:
        if 0 <= x < self.width and 0 <= y < self.height:
            i = (y * self.width + x) * 3
            self.buf[i] = color[0]
            self.buf[i + 1] = color[1]
            self.buf[i + 2] = color[2]

    def get_px(self, x: int, y: int) -> RGB:
        i = (y * self.width + x) * 3
        return (self.buf[i], self.buf[i + 1], self.buf[i + 2])

    def fill_rect(self, x0: int, y0: int, x1: int, y1: int, color: RGB) -> None:
        """填充半开矩形 [x0,x1) × [y0,y1)。"""
        x0 = max(0, x0)
        y0 = max(0, y0)
        x1 = min(self.width, x1)
        y1 = min(self.height, y1)
        if x1 <= x0 or y1 <= y0:
            return
        r, g, b = color
        for y in range(y0, y1):
            base = (y * self.width + x0) * 3
            for x in range(x0, x1):
                self.buf[base] = r
                self.buf[base + 1] = g
                self.buf[base + 2] = b
                base += 3

    def rect_outline(self, x0: int, y0: int, x1: int, y1: int, color: RGB,
                     thickness: int = 1) -> None:
        for t in range(thickness):
            self.hline(x0, x1 - 1, y0 + t, color)
            self.hline(x0, x1 - 1, y1 - 1 - t, color)
            self.vline(y0, y1 - 1, x0 + t, color)
            self.vline(y0, y1 - 1, x1 - 1 - t, color)

    def hline(self, x0: int, x1: int, y: int, color: RGB) -> None:
        if y < 0 or y >= self.height:
            return
        for x in range(max(0, x0), min(self.width, x1 + 1)):
            self.set_px(x, y, color)

    def vline(self, y0: int, y1: int, x: int, color: RGB) -> None:
        if x < 0 or x >= self.width:
            return
        for y in range(max(0, y0), min(self.height, y1 + 1)):
            self.set_px(x, y, color)

    def line(self, x0: int, y0: int, x1: int, y1: int, color: RGB,
             thickness: int = 1) -> None:
        """Bresenham 直线；thickness>1 时沿法向补点（仅小厚度）。"""
        dx = abs(x1 - x0)
        dy = -abs(y1 - y0)
        sx = 1 if x0 < x1 else -1
        sy = 1 if y0 < y1 else -1
        err = dx + dy
        points = []
        while True:
            points.append((x0, y0))
            if x0 == x1 and y0 == y1:
                break
            e2 = 2 * err
            if e2 >= dy:
                err += dy
                x0 += sx
            if e2 <= dx:
                err += dx
                y0 += sy
        r = thickness // 2
        for px, py in points:
            for oy in range(-r, thickness - r):
                for ox in range(-r, thickness - r):
                    self.set_px(px + ox, py + oy, color)

    def text(self, x: int, y: int, text: str, color: RGB, scale: int = 1,
             shadow: Optional[RGB] = None) -> int:
        return draw_text(self, x, y, text, color, scale=scale, shadow=shadow)

    def text_width(self, text: str, scale: int = 1) -> int:
        return text_width(text, scale)

    def to_png_bytes(self) -> bytes:
        return pngcodec.encode_png(
            self.width, self.height, 8, pngcodec.COLOR_TYPE_RGB,
            list(self.buf), srgb=True, software="lutproof-compare",
        )

    def write_png(self, path) -> None:
        pngcodec.write_png(
            path, self.width, self.height, 8, pngcodec.COLOR_TYPE_RGB,
            list(self.buf), srgb=True, software="lutproof-compare",
        )


def composite_panel(
    width: int,
    height: int,
    rgb8: Sequence[int],
    alpha8: Optional[Sequence[int]],
    bg: str = "checker",
    checker_cell: int = 8,
) -> Canvas:
    """把 8 位 RGBA（或无 alpha 的 RGB）面板合成到背景上，返回 Canvas。

    完全透明像素严格等于背景色；半透明像素做标准 source-over。
    """
    canvas = Canvas(width, height, background=(245, 245, 245))
    buf = canvas.buf
    has_alpha = alpha8 is not None
    for y in range(height):
        for x in range(width):
            i = (y * width + x)
            bi = i * 3
            br, bgc, bb = backdrop_color(x, y, bg, checker_cell)
            if not has_alpha:
                buf[bi] = rgb8[bi]
                buf[bi + 1] = rgb8[bi + 1]
                buf[bi + 2] = rgb8[bi + 2]
                continue
            a = alpha8[i]
            if a == 255:
                buf[bi] = rgb8[bi]
                buf[bi + 1] = rgb8[bi + 1]
                buf[bi + 2] = rgb8[bi + 2]
            elif a == 0:
                buf[bi] = br
                buf[bi + 1] = bgc
                buf[bi + 2] = bb
            else:
                sr, sg, sb = rgb8[bi], rgb8[bi + 1], rgb8[bi + 2]
                buf[bi] = (sr * a + br * (255 - a) + 127) // 255
                buf[bi + 1] = (sg * a + bgc * (255 - a) + 127) // 255
                buf[bi + 2] = (sb * a + bb * (255 - a) + 127) // 255
    return canvas


def draw_crosshair(canvas: Canvas, x: int, y: int, color: RGB = (255, 0, 200),
                   radius: int = 11) -> None:
    """在同坐标位置画探针十字与方框（两个面板用同一坐标调用）。"""
    canvas.line(x - radius, y, x - 3, y, color, thickness=1)
    canvas.line(x + 3, y, x + radius, y, color, thickness=1)
    canvas.line(x, y - radius, x, y - 3, color, thickness=1)
    canvas.line(x, y + 3, x, y + radius, color, thickness=1)
    canvas.rect_outline(x - 3, y - 3, x + 4, y + 4, color, thickness=1)


def draw_marker_tag(canvas: Canvas, x: int, y: int, tag: str,
                    color: RGB = (255, 0, 200)) -> None:
    """在标记旁画带深色描边的标签。"""
    tw = canvas.text_width(tag, 1)
    tx = min(x + 8, canvas.width - tw - 4)
    ty = max(2, y - 16)
    canvas.fill_rect(tx - 2, ty - 2, tx + tw + 4, ty + 11, (30, 30, 30))
    canvas.text(tx, ty, tag, color, scale=1)
