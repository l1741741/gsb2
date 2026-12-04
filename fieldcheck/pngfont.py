"""极简 PNG 编码与 5x7 位图字体绘制（仅用 zlib/struct，无第三方依赖）。

预览 PNG 与导出检查片里的追溯标签（源帧号、奇偶场、时间）都由这里绘制，
保证不依赖 PIL / drawtext / 字体文件。
"""

from __future__ import annotations

import struct
import zlib
from typing import Iterable

# ---------------------------------------------------------------------------
# 5x7 位图字体（字符为 7 行、每行 5 个像素，'#' 为落笔）
# ---------------------------------------------------------------------------
_FONT: dict[str, tuple[str, ...]] = {
    "0": ("01110", "10001", "10011", "10101", "11001", "10001", "01110"),
    "1": ("00100", "01100", "00100", "00100", "00100", "00100", "01110"),
    "2": ("01110", "10001", "00001", "00010", "00100", "01000", "11111"),
    "3": ("11110", "00001", "00001", "01110", "00001", "00001", "11110"),
    "4": ("00010", "00110", "01010", "10010", "11111", "00010", "00010"),
    "5": ("11111", "10000", "11110", "00001", "00001", "10001", "01110"),
    "6": ("00110", "01000", "10000", "11110", "10001", "10001", "01110"),
    "7": ("11111", "00001", "00010", "00100", "01000", "01000", "01000"),
    "8": ("01110", "10001", "10001", "01110", "10001", "10001", "01110"),
    "9": ("01110", "10001", "10001", "01111", "00001", "00010", "01100"),
    "A": ("01110", "10001", "10001", "11111", "10001", "10001", "10001"),
    "B": ("11110", "10001", "10001", "11110", "10001", "10001", "11110"),
    "C": ("01111", "10000", "10000", "10000", "10000", "10000", "01111"),
    "D": ("11110", "10001", "10001", "10001", "10001", "10001", "11110"),
    "E": ("11111", "10000", "10000", "11110", "10000", "10000", "11111"),
    "F": ("11111", "10000", "10000", "11110", "10000", "10000", "10000"),
    "G": ("01111", "10000", "10000", "10111", "10001", "10001", "01111"),
    "H": ("10001", "10001", "10001", "11111", "10001", "10001", "10001"),
    "I": ("01110", "00100", "00100", "00100", "00100", "00100", "01110"),
    "J": ("00111", "00010", "00010", "00010", "00010", "10010", "01100"),
    "K": ("10001", "10010", "10100", "11000", "10100", "10010", "10001"),
    "L": ("11000", "10000", "10000", "10000", "10000", "10000", "11111"),
    "M": ("10001", "11011", "10101", "10101", "10001", "10001", "10001"),
    "N": ("10001", "11001", "10101", "10011", "10001", "10001", "10001"),
    "O": ("01110", "10001", "10001", "10001", "10001", "10001", "01110"),
    "P": ("11110", "10001", "10001", "11110", "10000", "10000", "10000"),
    "Q": ("01110", "10001", "10001", "10001", "10101", "10010", "01101"),
    "R": ("11110", "10001", "10001", "11110", "10100", "10010", "10001"),
    "S": ("01111", "10000", "10000", "01110", "00001", "00001", "11110"),
    "T": ("11111", "00100", "00100", "00100", "00100", "00100", "00100"),
    "U": ("10001", "10001", "10001", "10001", "10001", "10001", "01110"),
    "V": ("10001", "10001", "10001", "10001", "10001", "01010", "00100"),
    "W": ("10001", "10001", "10001", "10101", "10101", "11011", "10001"),
    "X": ("10001", "10001", "01010", "00100", "01010", "10001", "10001"),
    "Y": ("10001", "10001", "01010", "00100", "00100", "00100", "00100"),
    "Z": ("11111", "00001", "00010", "00100", "01000", "10000", "11111"),
    " ": ("00000",) * 7,
    ".": ("00000", "00000", "00000", "00000", "00000", "00110", "00110"),
    ",": ("00000", "00000", "00000", "00000", "00110", "00100", "01000"),
    ":": ("00000", "00110", "00110", "00000", "00110", "00110", "00000"),
    ";": ("00000", "00110", "00110", "00000", "00110", "00100", "01000"),
    "-": ("00000", "00000", "00000", "11111", "00000", "00000", "00000"),
    "_": ("00000", "00000", "00000", "00000", "00000", "00000", "11111"),
    "/": ("00001", "00010", "00010", "00100", "01000", "01000", "10000"),
    "\\": ("10000", "01000", "01000", "00100", "00010", "00010", "00001"),
    "#": ("01010", "01010", "11111", "01010", "11111", "01010", "01010"),
    "+": ("00000", "00100", "00100", "11111", "00100", "00100", "00100"),
    "=": ("00000", "00000", "11111", "00000", "11111", "00000", "00000"),
    "(": ("00010", "00100", "01000", "01000", "01000", "00100", "00010"),
    ")": ("01000", "00100", "00010", "00010", "00010", "00100", "01000"),
    "[": ("01110", "01000", "01000", "01000", "01000", "01000", "01110"),
    "]": ("01110", "00010", "00010", "00010", "00010", "00010", "01110"),
    "%": ("11001", "11010", "00010", "00100", "01000", "01011", "10011"),
    "!": ("00100", "00100", "00100", "00100", "00100", "00000", "00100"),
    "?": ("01110", "10001", "00001", "00010", "00100", "00000", "00100"),
    "*": ("00000", "10101", "01110", "11111", "01110", "10101", "00000"),
    "'": ("00100", "00100", "01000", "00000", "00000", "00000", "00000"),
    '"': ("01010", "01010", "00000", "00000", "00000", "00000", "00000"),
    "|": ("00100", "00100", "00100", "00100", "00100", "00100", "00100"),
    "<": ("00010", "00100", "01000", "10000", "01000", "00100", "00010"),
    ">": ("01000", "00100", "00010", "00001", "00010", "00100", "01000"),
    "&": ("01100", "10010", "10100", "01000", "10101", "10010", "01101"),
}

FONT_HEIGHT = 7
CHAR_ADVANCE = 6  # 5 像素字形 + 1 像素间距


def text_width(text: str, scale: int = 1) -> int:
    return max(0, len(text) * CHAR_ADVANCE * scale - scale)


def _fill_rect(buf: bytearray, w: int, h: int, x0: int, y0: int,
               rw: int, rh: int, color: tuple[int, int, int]) -> None:
    x0 = max(0, x0)
    y0 = max(0, y0)
    x1 = min(w, x0 + rw)
    y1 = min(h, y0 + rh)
    if x1 <= x0 or y1 <= y0:
        return
    r, g, b = color
    row_bytes = w * 3
    for y in range(y0, y1):
        start = y * row_bytes + x0 * 3
        for x in range(x0, x1):
            i = start + x * 3 - x0 * 3
            buf[i] = r
            buf[i + 1] = g
            buf[i + 2] = b


def draw_text(buf: bytearray, w: int, h: int, text: str, x: int, y: int,
              scale: int = 2, color: tuple[int, int, int] = (255, 255, 0),
              shadow: tuple[int, int, int] | None = (0, 0, 0)) -> None:
    """在 RGB24 字节缓冲上绘制文字（大写/数字/常用符号；小写自动转大写）。"""
    cx = x
    for raw_ch in text:
        ch = raw_ch.upper()
        glyph = _FONT.get(ch) or _FONT.get("?")
        if shadow is not None:
            for row_idx, row in enumerate(glyph):
                for col_idx, bit in enumerate(row):
                    if bit == "1":
                        _fill_rect(buf, w, h,
                                    cx + col_idx * scale + scale,
                                    y + row_idx * scale + scale,
                                    scale, scale, shadow)
        for row_idx, row in enumerate(glyph):
            for col_idx, bit in enumerate(row):
                if bit == "1":
                    _fill_rect(buf, w, h,
                                cx + col_idx * scale,
                                y + row_idx * scale,
                                scale, scale, color)
        cx += CHAR_ADVANCE * scale


def draw_label_bar(buf: bytearray, w: int, h: int, lines: Iterable[str],
                   scale: int | None = None,
                   fg: tuple[int, int, int] = (255, 235, 90),
                   bg: tuple[int, int, int] = (0, 0, 0)) -> int:
    """在画面顶部绘制半透明感（纯黑）标签条，返回标签条高度。"""
    lines = list(lines)
    if scale is None:
        scale = max(2, min(4, w // 420))
    pad = max(3, scale * 2)
    line_h = FONT_HEIGHT * scale + scale
    bar_h = pad * 2 + line_h * len(lines) - scale
    _fill_rect(buf, w, h, 0, 0, w, bar_h, bg)
    y = pad
    for line in lines:
        # 超长时按宽度缩小字号（最少 1 仍可能超宽则截断）
        s = scale
        while s > 1 and text_width(line, s) + pad * 2 > w:
            s -= 1
        draw_text(buf, w, h, line, pad, y, scale=s, color=fg)
        y += line_h
    return bar_h


def trace_lines(*, tool: str = "FIELDCHECK", src_index: int | None = None,
                parity: str | None = None, time_sec: float | None = None,
                order: str | None = None, step: int | None = None,
                interval_id: str | None = None) -> list[str]:
    """生成追溯标签的两行文本（全部 ASCII，字体可覆盖）。"""
    line1_parts = [tool]
    if interval_id:
        line1_parts.append(f"INT {interval_id}")
    if order:
        line1_parts.append(f"ORDER {order.upper()}")
    if step is not None:
        line1_parts.append(f"STEP {step:03d}")
    line2_parts = []
    if src_index is not None:
        line2_parts.append(f"SRC FRAME {src_index:06d}")
    if parity:
        line2_parts.append(parity.upper())
    if time_sec is not None:
        line2_parts.append(f"T={time_sec:.3f}S")
    return [" ".join(line1_parts), " ".join(line2_parts)]


# ---------------------------------------------------------------------------
# PNG 编码
# ---------------------------------------------------------------------------
def _chunk(tag: bytes, data: bytes) -> bytes:
    chunk = tag + data
    return struct.pack(">I", len(data)) + chunk + struct.pack(">I", zlib.crc32(chunk) & 0xFFFFFFFF)


def rgb_png_bytes(width: int, height: int, rgb: bytes | bytearray) -> bytes:
    """把 RGB24 像素缓冲编码为 PNG（8-bit、color type 2）。"""
    expected = width * height * 3
    if len(rgb) < expected:
        raise ValueError(f"RGB 数据长度 {len(rgb)} 小于 {width}x{height} 需要的 {expected}")
    row_bytes = width * 3
    raw = bytearray()
    for y in range(height):
        raw.append(0)  # filter type 0: None
        raw.extend(rgb[y * row_bytes:(y + 1) * row_bytes])
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    return (b"\x89PNG\r\n\x1a\n"
            + _chunk(b"IHDR", ihdr)
            + _chunk(b"IDAT", zlib.compress(bytes(raw), level=6))
            + _chunk(b"IEND", b""))


def write_rgb_png(path: str, width: int, height: int, rgb: bytes | bytearray) -> None:
    data = rgb_png_bytes(width, height, rgb)
    with open(path, "wb") as fh:
        fh.write(data)
