"""Tiny pure-stdlib imaging helpers: 5x7 bitmap text, PNG encoder, panel compositing.

The inspection tool deliberately has no third-party Python dependencies:
ffmpeg decodes video to raw frames, and this module draws boundary overlays and
writes PNGs with zlib only.
"""
from __future__ import annotations

import struct
import zlib
from pathlib import Path

# ---------------------------------------------------------------------------
# 5x7 bitmap font (row-major, '1' = lit). Uppercase + common punctuation.
# ---------------------------------------------------------------------------
FONT: dict[str, list[str]] = {
    "A": ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
    "B": ["11110", "10001", "10001", "11110", "10001", "10001", "11110"],
    "C": ["01111", "10000", "10000", "10000", "10000", "10000", "01111"],
    "D": ["11110", "10001", "10001", "10001", "10001", "10001", "11110"],
    "E": ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
    "F": ["11111", "10000", "10000", "11110", "10000", "10000", "10000"],
    "G": ["01111", "10000", "10000", "10111", "10001", "10001", "01111"],
    "H": ["10001", "10001", "10001", "11111", "10001", "10001", "10001"],
    "I": ["11111", "00100", "00100", "00100", "00100", "00100", "11111"],
    "J": ["00111", "00010", "00010", "00010", "10010", "10010", "01100"],
    "K": ["10001", "10010", "10100", "11000", "10100", "10010", "10001"],
    "L": ["10000", "10000", "10000", "10000", "10000", "10000", "11111"],
    "M": ["10001", "11011", "10101", "10101", "10001", "10001", "10001"],
    "N": ["10001", "11001", "10101", "10011", "10001", "10001", "10001"],
    "O": ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
    "P": ["11110", "10001", "10001", "11110", "10000", "10000", "10000"],
    "Q": ["01110", "10001", "10001", "10001", "10101", "10010", "01101"],
    "R": ["11110", "10001", "10001", "11110", "10100", "10010", "10001"],
    "S": ["01111", "10000", "10000", "01110", "00001", "00001", "11110"],
    "T": ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
    "U": ["10001", "10001", "10001", "10001", "10001", "10001", "01110"],
    "V": ["10001", "10001", "10001", "10001", "10001", "01010", "00100"],
    "W": ["10001", "10001", "10001", "10101", "10101", "11011", "10001"],
    "X": ["10001", "10001", "01010", "00100", "01010", "10001", "10001"],
    "Y": ["10001", "10001", "01010", "00100", "00100", "00100", "00100"],
    "Z": ["11111", "00001", "00010", "00100", "01000", "10000", "11111"],
    "0": ["01110", "10001", "10011", "10101", "11001", "10001", "01110"],
    "1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
    "2": ["01110", "10001", "00001", "00010", "00100", "01000", "11111"],
    "3": ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
    "4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
    "5": ["11111", "10000", "10000", "11110", "00001", "00001", "11110"],
    "6": ["01110", "10000", "10000", "11110", "10001", "10001", "01110"],
    "7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
    "8": ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
    "9": ["01110", "10001", "10001", "01111", "00001", "00001", "01110"],
    " ": ["00000", "00000", "00000", "00000", "00000", "00000", "00000"],
    ".": ["00000", "00000", "00000", "00000", "00000", "00110", "00110"],
    ",": ["00000", "00000", "00000", "00000", "00110", "00110", "01100"],
    ":": ["00000", "00110", "00110", "00000", "00110", "00110", "00000"],
    ";": ["00000", "00110", "00110", "00000", "00110", "00110", "01100"],
    "-": ["00000", "00000", "00000", "11111", "00000", "00000", "00000"],
    "_": ["00000", "00000", "00000", "00000", "00000", "00000", "11111"],
    "#": ["01010", "01010", "11111", "01010", "11111", "01010", "01010"],
    "/": ["00001", "00010", "00010", "00100", "01000", "01000", "10000"],
    "=": ["00000", "00000", "11111", "00000", "11111", "00000", "00000"],
    "+": ["00000", "00100", "00100", "11111", "00100", "00100", "00000"],
    "%": ["11001", "11010", "00010", "00100", "01000", "01011", "10011"],
    "[": ["01110", "01000", "01000", "01000", "01000", "01000", "01110"],
    "]": ["01110", "00010", "00010", "00010", "00010", "00010", "01110"],
    "(": ["00010", "00100", "01000", "01000", "01000", "00100", "00010"],
    ")": ["01000", "00100", "00010", "00010", "00010", "00100", "01000"],
    "!": ["00100", "00100", "00100", "00100", "00100", "00000", "00100"],
    "?": ["01110", "10001", "00001", "00010", "00100", "00000", "00100"],
    "*": ["00000", "10101", "01110", "11111", "01110", "10101", "00000"],
    "|": ["00100", "00100", "00100", "00100", "00100", "00100", "00100"],
    ">": ["01000", "00100", "00010", "00001", "00010", "00100", "01000"],
    "<": ["00010", "00100", "01000", "10000", "01000", "00100", "00010"],
    "'": ["00100", "00100", "01000", "00000", "00000", "00000", "00000"],
    '"': ["01010", "01010", "01010", "00000", "00000", "00000", "00000"],
    "\\": ["10000", "01000", "01000", "00100", "00010", "00010", "00001"],
}

GREEN = (0, 230, 118)
RED = (255, 82, 82)
YELLOW = (255, 214, 0)
WHITE = (235, 235, 235)
BG = (16, 17, 22)


def text_width(text: str, scale: int = 1) -> int:
    return max(0, len(text) * 6 * scale - scale)


def draw_text(buf: bytearray, w: int, h: int, text: str, x: int, y: int,
              color: tuple[int, int, int], scale: int = 1) -> int:
    """Draw ASCII text into an RGB bytearray. Returns the x after the text."""
    cx = x
    for ch in text.upper():
        glyph = FONT.get(ch, FONT["?"])
        for row, bits in enumerate(glyph):
            for col, bit in enumerate(bits):
                if bit != "1":
                    continue
                px0 = cx + col * scale
                py0 = y + row * scale
                for sy in range(scale):
                    py = py0 + sy
                    if py < 0 or py >= h:
                        continue
                    for sx in range(scale):
                        px = px0 + sx
                        if 0 <= px < w:
                            i = (py * w + px) * 3
                            buf[i], buf[i + 1], buf[i + 2] = color
        cx += 6 * scale
    return cx


def _set_px(buf: bytearray, w: int, h: int, x: int, y: int,
            color: tuple[int, int, int]) -> None:
    if 0 <= x < w and 0 <= y < h:
        i = (y * w + x) * 3
        buf[i], buf[i + 1], buf[i + 2] = color


def draw_rect_px(buf: bytearray, w: int, h: int, x0: int, y0: int,
                 x1: int, y1: int, color: tuple[int, int, int],
                 thick: int = 3, dashed: bool = False,
                 dash: int = 12, gap: int = 7) -> None:
    """Draw a rectangle outline with pixel coordinates (x1/y1 inclusive)."""
    x0, y0 = max(0, x0), max(0, y0)
    x1, y1 = min(w - 1, x1), min(h - 1, y1)
    if x1 < x0 or y1 < y0:
        return

    def hline(y: int, xa: int, xb: int) -> None:
        if dashed:
            pos = xa
            while pos <= xb:
                end = min(xb, pos + dash - 1)
                for x in range(pos, end + 1):
                    for t in range(thick):
                        _set_px(buf, w, h, x, y + t, color)
                pos += dash + gap
        else:
            for x in range(xa, xb + 1):
                for t in range(thick):
                    _set_px(buf, w, h, x, y + t, color)

    def vline(x: int, ya: int, yb: int) -> None:
        if dashed:
            pos = ya
            while pos <= yb:
                end = min(yb, pos + dash - 1)
                for y in range(pos, end + 1):
                    for t in range(thick):
                        _set_px(buf, w, h, x + t, y, color)
                pos += dash + gap
        else:
            for y in range(ya, yb + 1):
                for t in range(thick):
                    _set_px(buf, w, h, x + t, y, color)

    hline(y0, x0, x1)
    hline(y1 - thick + 1, x0, x1)
    vline(x0, y0, y1)
    vline(x1 - thick + 1, y0, y1)


def draw_rect_frac(buf: bytearray, w: int, h: int, rect: tuple[float, float, float, float],
                   color: tuple[int, int, int], thick: int = 3,
                   dashed: bool = False) -> None:
    l, t, r, b = rect
    draw_rect_px(buf, w, h,
                 int(round(l * w)), int(round(t * h)),
                 int(round(r * w)) - 1, int(round(b * h)) - 1,
                 color, thick=thick, dashed=dashed)


def write_png(path: str | Path, width: int, height: int, rgb: bytes | bytearray) -> None:
    """Encode an RGB24 buffer as a non-interlaced PNG using zlib only."""
    if len(rgb) != width * height * 3:
        raise ValueError(f"RGB buffer size {len(rgb)} != {width}*{height}*3")

    def chunk(kind: bytes, data: bytes) -> bytes:
        body = kind + data
        return (struct.pack(">I", len(data)) + body
                + struct.pack(">I", zlib.crc32(body) & 0xFFFFFFFF))

    raw = bytearray()
    row_bytes = width * 3
    for y in range(height):
        raw.append(0)  # filter type 0 (none)
        start = y * row_bytes
        raw.extend(rgb[start:start + row_bytes])

    png = (b"\x89PNG\r\n\x1a\n"
           + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
           + chunk(b"IDAT", zlib.compress(bytes(raw), 6))
           + chunk(b"IEND", b""))
    Path(path).write_bytes(png)


def compose_pair_screenshot(panels: list[dict], out_path: str | Path,
                             footer: str = "") -> Path:
    """Compose 2 (or more) RGB panels side by side with boundary overlays.

    Each panel dict: rgb (bytearray RGB), w, h, rect (display frac of THIS panel,
    solid own boundary), ghost (display frac, dashed counterpart), color,
    title, subtitle.
    """
    margin = 18
    gap = 26
    header_h = 48
    footer_h = 28 if footer else 10
    pw = panels[0]["w"]
    ph_max = max(p["h"] for p in panels)
    canvas_w = margin * 2 + len(panels) * pw + gap * (len(panels) - 1)
    canvas_h = margin + header_h + ph_max + footer_h + margin
    canvas = bytearray(canvas_w * canvas_h * 3)
    for i in range(0, len(canvas), 3):
        canvas[i], canvas[i + 1], canvas[i + 2] = BG

    for idx, p in enumerate(panels):
        px = margin + idx * (pw + gap)
        py = margin + header_h + (ph_max - p["h"]) // 2
        src = p["rgb"]
        sw, sh = p["w"], p["h"]
        for y in range(sh):
            dst_off = ((py + y) * canvas_w + px) * 3
            src_off = y * sw * 3
            canvas[dst_off:dst_off + sw * 3] = src[src_off:src_off + sw * 3]

        # thin frame around the video panel
        draw_rect_px(canvas, canvas_w, canvas_h, px - 1, py - 1,
                     px + pw, py + sh, (70, 72, 84), thick=1)

        # counterpart boundary first (dashed), own boundary on top (solid)
        if p.get("ghost"):
            gl, gt, gr, gb = p["ghost"]
            draw_rect_px(canvas, canvas_w, canvas_h,
                          int(round(px + gl * pw)), int(round(py + gt * sh)),
                          int(round(px + gr * pw)) - 1, int(round(py + gb * sh)) - 1,
                          YELLOW, thick=2, dashed=True)
        if p.get("rect"):
            rl, rt, rr, rb = p["rect"]
            draw_rect_px(canvas, canvas_w, canvas_h,
                          int(round(px + rl * pw)), int(round(py + rt * sh)),
                          int(round(px + rr * pw)) - 1, int(round(py + rb * sh)) - 1,
                          p.get("color", GREEN), thick=4)

        draw_text(canvas, canvas_w, canvas_h, p.get("title", ""),
                  px, margin + 4, p.get("color", WHITE), scale=2)
        draw_text(canvas, canvas_w, canvas_h, p.get("subtitle", ""),
                  px, margin + 32, (205, 208, 220), scale=1)

    if footer:
        draw_text(canvas, canvas_w, canvas_h, footer,
                  margin, canvas_h - margin - 16, (170, 174, 190), scale=1)

    out = Path(out_path)
    out.parent.mkdir(parents=True, exist_ok=True)
    write_png(out, canvas_w, canvas_h, canvas)
    return out
