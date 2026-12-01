"""纯 Python 2D 画布: 矩形 / 圆 / 位图文字 / 图像缩放与粘贴。

接触表合成、测试片帧绘制、标注视频帧都用它, 输出统一为 RGB888。
缩放提供双线性 (放大/一般缩小) 与盒式平均 (大幅缩小, 对文字更友好)。
"""

from __future__ import annotations

from pathlib import Path
from typing import Iterable, Optional, Sequence, Tuple, Union

from . import bitmapfont as font
from .pngcodec import PNGImage, read_png, write_png

Color = Tuple[int, int, int]


def blend(dst: bytearray, idx: int, color: Color, alpha: float) -> None:
    a = max(0.0, min(1.0, alpha))
    if a >= 1.0:
        dst[idx] = color[0]
        dst[idx + 1] = color[1]
        dst[idx + 2] = color[2]
    elif a > 0.0:
        dst[idx] = int(dst[idx] * (1 - a) + color[0] * a)
        dst[idx + 1] = int(dst[idx + 1] * (1 - a) + color[1] * a)
        dst[idx + 2] = int(dst[idx + 2] * (1 - a) + color[2] * a)


class Canvas:
    def __init__(self, width: int, height: int, background: Color = (16, 18, 24)):
        if width <= 0 or height <= 0:
            raise ValueError(f"画布尺寸非法: {width}x{height}")
        self.w = width
        self.h = height
        self.buf = bytearray(width * height * 3)
        r, g, b = background
        # 逐行填充比逐像素快
        row = bytes((r, g, b)) * width
        for y in range(height):
            self.buf[y * width * 3:(y + 1) * width * 3] = row

    # ---- 基础图元 ----
    def set_pixel(self, x: int, y: int, color: Color, alpha: float = 1.0) -> None:
        if 0 <= x < self.w and 0 <= y < self.h:
            blend(self.buf, (y * self.w + x) * 3, color, alpha)

    def fill_rect(self, x: int, y: int, w: int, h: int,
                  color: Color, alpha: float = 1.0) -> None:
        if w <= 0 or h <= 0:
            return
        x0, y0 = max(0, x), max(0, y)
        x1, y1 = min(self.w, x + w), min(self.h, y + h)
        if x0 >= x1 or y0 >= y1:
            return
        if alpha >= 1.0:
            row = bytes(color) * (x1 - x0)
            for yy in range(y0, y1):
                off = (yy * self.w + x0) * 3
                self.buf[off:off + (x1 - x0) * 3] = row
        else:
            for yy in range(y0, y1):
                for xx in range(x0, x1):
                    blend(self.buf, (yy * self.w + xx) * 3, color, alpha)

    def outline_rect(self, x: int, y: int, w: int, h: int,
                     color: Color, thickness: int = 2, alpha: float = 1.0) -> None:
        t = max(1, thickness)
        self.fill_rect(x, y, w, t, color, alpha)
        self.fill_rect(x, y + h - t, w, t, color, alpha)
        self.fill_rect(x, y, t, h, color, alpha)
        self.fill_rect(x + w - t, y, t, h, color, alpha)

    def fill_disc(self, cx: int, cy: int, radius: int, color: Color,
                  alpha: float = 1.0) -> None:
        r2 = radius * radius
        for yy in range(cy - radius, cy + radius + 1):
            for xx in range(cx - radius, cx + radius + 1):
                dx, dy = xx - cx, yy - cy
                if dx * dx + dy * dy <= r2 and 0 <= xx < self.w and 0 <= yy < self.h:
                    blend(self.buf, (yy * self.w + xx) * 3, color, alpha)

    def draw_line(self, x0: int, y0: int, x1: int, y1: int,
                  color: Color, thickness: int = 1) -> None:
        # 简单 Bresenham + 粗线用方块
        dx, dy = abs(x1 - x0), abs(y1 - y0)
        sx = 1 if x0 < x1 else -1
        sy = 1 if y0 < y1 else -1
        err = dx - dy
        while True:
            self.fill_rect(x0 - thickness // 2, y0 - thickness // 2,
                           thickness, thickness, color)
            if x0 == x1 and y0 == y1:
                break
            e2 = 2 * err
            if e2 > -dy:
                err -= dy
                x0 += sx
            if e2 < dx:
                err += dx
                y0 += sy

    # ---- 文字 ----
    def text_size(self, text: str, scale: int = 2) -> Tuple[int, int]:
        return font.text_width(text, scale), font.text_height(scale)

    def draw_text(self, text: str, x: int, y: int, scale: int = 2,
                  color: Color = (235, 238, 245),
                  shadow: Optional[Color] = None,
                  shadow_offset: Tuple[int, int] = (2, 2),
                  alpha: float = 1.0) -> int:
        """绘制大写化的位图文字, 返回文本宽度。``y`` 为字形顶部。"""
        if shadow is not None:
            ox, oy = shadow_offset
            self._draw_text_raw(text, x + ox, y + oy, scale, shadow, alpha)
        self._draw_text_raw(text, x, y, scale, color, alpha)
        return font.text_width(text, scale)

    def _draw_text_raw(self, text: str, x: int, y: int, scale: int,
                       color: Color, alpha: float) -> None:
        pen_x = x
        for ch in text:
            rows = font.glyph_rows(ch)
            for ry, row in enumerate(rows):
                for rx, cell in enumerate(row):
                    if cell != "#":
                        continue
                    px = pen_x + rx * scale
                    py = y + ry * scale
                    self.fill_rect(px, py, scale, scale, color, alpha)
            pen_x += font.ADVANCE * scale

    def draw_text_centered(self, text: str, cx: int, y: int, scale: int = 2,
                            color: Color = (235, 238, 245), **kw) -> int:
        w = self.text_size(text, scale)[0]
        return self.draw_text(text, cx - w // 2, y, scale, color, **kw)

    def wrap_text(self, text: str, max_width: int, scale: int = 2) -> list[str]:
        """按像素宽度把文本按空格折行 (超长单词硬切)。"""
        words = text.split(" ")
        lines: list[str] = []
        cur = ""
        for word in words:
            trial = word if not cur else cur + " " + word
            if font.text_width(trial, scale) <= max_width or not cur:
                cur = trial
                while font.text_width(cur, scale) > max_width and len(cur) > 1:
                    # 硬切超长 token
                    cut = len(cur) - 1
                    while cut > 1 and font.text_width(cur[:cut], scale) > max_width:
                        cut -= 1
                    lines.append(cur[:cut])
                    cur = cur[cut:]
            else:
                lines.append(cur)
                cur = word
        if cur:
            lines.append(cur)
        return lines or [""]

    # ---- 图像 ----
    def blit_png(self, img: PNGImage, x: int, y: int,
                 dst_w: Optional[int] = None, dst_h: Optional[int] = None,
                 resample: str = "bilinear") -> None:
        rgb = img.rgb
        sw, sh = img.width, img.height
        dw = sw if dst_w is None else dst_w
        dh = sh if dst_h is None else dst_h
        if (dw, dh) == (sw, sh):
            self._blit_rgb(rgb, sw, sh, x, y)
        else:
            scaled = resize_rgb(rgb, sw, sh, dw, dh, resample)
            self._blit_rgb(scaled, dw, dh, x, y)

    def _blit_rgb(self, rgb: bytes, w: int, h: int, x: int, y: int) -> None:
        x0, y0 = max(0, x), max(0, y)
        x1, y1 = min(self.w, x + w), min(self.h, y + h)
        if x0 >= x1 or y0 >= y1:
            return
        for yy in range(y0, y1):
            src_row = yy - y
            dst_off = (yy * self.w + x0) * 3
            src_off = (src_row * w + (x0 - x)) * 3
            copy_len = (x1 - x0) * 3
            self.buf[dst_off:dst_off + copy_len] = rgb[src_off:src_off + copy_len]

    def to_png(self, path: Union[str, Path]) -> Path:
        return write_png(path, self.w, self.h, bytes(self.buf))

    def rgb_bytes(self) -> bytes:
        return bytes(self.buf)


def load_canvas(path: Union[str, Path]) -> Canvas:
    img = read_png(path)
    c = Canvas(img.width, img.height)
    c.buf = bytearray(img.rgb)
    return c


def resize_rgb(src: bytes, sw: int, sh: int, dw: int, dh: int,
               method: str = "bilinear") -> bytes:
    """缩放 RGB888。``box`` 为盒式平均 (缩小文字更稳), 其余双线性。"""
    if dw == sw and dh == sh:
        return src
    if method == "box" and dw <= sw and dh <= sh:
        return _resize_box(src, sw, sh, dw, dh)
    return _resize_bilinear(src, sw, sh, dw, dh)


def _resize_bilinear(src: bytes, sw: int, sh: int, dw: int, dh: int) -> bytes:
    out = bytearray(dw * dh * 3)
    for dy in range(dh):
        sy = (dy + 0.5) * sh / dh - 0.5
        sy = min(max(sy, 0.0), sh - 1.0)
        y0 = int(math_floor(sy))
        y1 = min(sh - 1, y0 + 1)
        wy = sy - y0
        for dx in range(dw):
            sx = (dx + 0.5) * sw / dw - 0.5
            sx = min(max(sx, 0.0), sw - 1.0)
            x0 = int(math_floor(sx))
            x1 = min(sw - 1, x0 + 1)
            wx = sx - x0
            o = (dy * dw + dx) * 3
            for c in range(3):
                v00 = src[(y0 * sw + x0) * 3 + c]
                v01 = src[(y0 * sw + x1) * 3 + c]
                v10 = src[(y1 * sw + x0) * 3 + c]
                v11 = src[(y1 * sw + x1) * 3 + c]
                top = v00 * (1 - wx) + v01 * wx
                bot = v10 * (1 - wx) + v11 * wx
                out[o + c] = int(top * (1 - wy) + bot * wy)
    return bytes(out)


def math_floor(v: float) -> int:
    import math
    return math.floor(v)


def _resize_box(src: bytes, sw: int, sh: int, dw: int, dh: int) -> bytes:
    """区域平均: 每个目标像素覆盖源图的一个矩形, 按面积加权。"""
    out = bytearray(dw * dh * 3)
    for dy in range(dh):
        sy0 = int(dy * sh / dh)
        sy1 = max(sy0 + 1, int((dy + 1) * sh / dh))
        for dx in range(dw):
            sx0 = int(dx * sw / dw)
            sx1 = max(sx0 + 1, int((dx + 1) * sw / dw))
            acc = [0, 0, 0]
            count = 0
            for sy in range(sy0, sy1):
                base = sy * sw
                for sx in range(sx0, sx1):
                    i = (base + sx) * 3
                    acc[0] += src[i]
                    acc[1] += src[i + 1]
                    acc[2] += src[i + 2]
                    count += 1
            o = (dy * dw + dx) * 3
            out[o] = acc[0] // count
            out[o + 1] = acc[1] // count
            out[o + 2] = acc[2] // count
    return bytes(out)
