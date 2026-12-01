"""Tiny dependency-free 5x7 bitmap font, RGB canvas and template OCR.

The same glyph table is used to *render* text into generated frames / proxy
cards and to *read it back* from decoded frames (binarised template match),
which lets the self-verification prove what number a frame actually shows
after H.264 encoding and scaling.
"""

from __future__ import annotations

from dataclasses import dataclass

GLYPH_W = 5
GLYPH_H = 7

# Each glyph is 7 rows of 5 cells; '#' is an inked pixel.
GLYPHS: dict[str, tuple[str, ...]] = {
    " ": (".....", ".....", ".....", ".....", ".....", ".....", "....."),
    "0": (".###.", "#...#", "#..##", "#.#.#", "##..#", "#...#", ".###."),
    "1": ("..#..", ".##..", "..#..", "..#..", "..#..", "..#..", ".###."),
    "2": (".###.", "#...#", "....#", "...#.", "..#..", ".#...", "#####"),
    "3": ("####.", "....#", "....#", ".###.", "....#", "....#", "####."),
    "4": ("...#.", "..##.", ".#.#.", "#..#.", "#####", "...#.", "...#."),
    "5": ("#####", "#....", "####.", "....#", "....#", "#...#", ".###."),
    "6": ("..##.", ".#...", "#....", "####.", "#...#", "#...#", ".###."),
    "7": ("#####", "....#", "...#.", "..#..", ".#...", ".#...", ".#..."),
    "8": (".###.", "#...#", "#...#", ".###.", "#...#", "#...#", ".###."),
    "9": (".###.", "#...#", "#...#", ".####", "....#", "...#.", ".##.."),
    "A": (".###.", "#...#", "#...#", "#####", "#...#", "#...#", "#...#"),
    "B": ("####.", "#...#", "#...#", "####.", "#...#", "#...#", "####."),
    "C": (".####", "#....", "#....", "#....", "#....", "#....", ".####"),
    "D": ("####.", "#...#", "#...#", "#...#", "#...#", "#...#", "####."),
    "E": ("#####", "#....", "#....", "####.", "#....", "#....", "#####"),
    "F": ("#####", "#....", "#....", "####.", "#....", "#....", "#...."),
    "G": (".####", "#....", "#....", "#.###", "#...#", "#...#", ".####"),
    "H": ("#...#", "#...#", "#...#", "#####", "#...#", "#...#", "#...#"),
    "I": (".###.", "..#..", "..#..", "..#..", "..#..", "..#..", ".###."),
    "J": ("..###", "...#.", "...#.", "...#.", "#..#.", "#..#.", ".##.."),
    "K": ("#...#", "#..#.", "#.#..", "##...", "#.#..", "#..#.", "#...#"),
    "L": ("#....", "#....", "#....", "#....", "#....", "#....", "#####"),
    "M": ("#...#", "##.##", "#.#.#", "#.#.#", "#...#", "#...#", "#...#"),
    "N": ("#...#", "##..#", "#.#.#", "#..##", "#...#", "#...#", "#...#"),
    "O": (".###.", "#...#", "#...#", "#...#", "#...#", "#...#", ".###."),
    "P": ("####.", "#...#", "#...#", "####.", "#....", "#....", "#...."),
    "Q": (".###.", "#...#", "#...#", "#...#", "#.#.#", "#..#.", ".##.#"),
    "R": ("####.", "#...#", "#...#", "####.", "#.#..", "#..#.", "#...#"),
    "S": (".####", "#....", "#....", ".###.", "....#", "....#", "####."),
    "T": ("#####", "..#..", "..#..", "..#..", "..#..", "..#..", "..#.."),
    "U": ("#...#", "#...#", "#...#", "#...#", "#...#", "#...#", ".###."),
    "V": ("#...#", "#...#", "#...#", "#...#", "#...#", ".#.#.", "..#.."),
    "W": ("#...#", "#...#", "#...#", "#.#.#", "#.#.#", "##.##", "#...#"),
    "X": ("#...#", "#...#", ".#.#.", "..#..", ".#.#.", "#...#", "#...#"),
    "Y": ("#...#", "#...#", ".#.#.", "..#..", "..#..", "..#..", "..#.."),
    "Z": ("#####", "....#", "...#.", "..#..", ".#...", "#....", "#####"),
    ":": (".....", "..#..", "..#..", ".....", "..#..", "..#..", "....."),
    ";": (".....", "..#..", "..#..", ".....", "..#..", "..#..", ".#..."),
    ".": (".....", ".....", ".....", ".....", ".....", "..#..", "..#.."),
    ",": (".....", ".....", ".....", ".....", "..#..", "..#..", ".#..."),
    "-": (".....", ".....", ".....", "#####", ".....", ".....", "....."),
    "_": (".....", ".....", ".....", ".....", ".....", ".....", "#####"),
    "/": ("....#", "....#", "...#.", "..#..", ".#...", "#....", "#...."),
    "\\": ("#....", "#....", ".#...", "..#..", "...#.", "....#", "....#"),
    "#": (".#.#.", ".#.#.", "#####", ".#.#.", "#####", ".#.#.", ".#.#."),
    "|": ("..#..", "..#..", "..#..", "..#..", "..#..", "..#..", "..#.."),
    "=": (".....", ".....", "#####", ".....", "#####", ".....", "....."),
    "+": (".....", "..#..", "..#..", "#####", "..#..", "..#..", "....."),
    "?": (".###.", "#...#", "....#", "...#.", "..#..", ".....", "..#.."),
    "!": ("..#..", "..#..", "..#..", "..#..", "..#..", ".....", "..#.."),
    "'": ("..#..", "..#..", ".#...", ".....", ".....", ".....", "....."),
    '"': (".#.#.", ".#.#.", ".#.#.", ".....", ".....", ".....", "....."),
    "(": ("...#.", "..#..", ".#...", ".#...", ".#...", "..#..", "...#."),
    ")": (".#...", "..#..", "...#.", "...#.", "...#.", "..#..", ".#..."),
    "[": (".###.", ".#...", ".#...", ".#...", ".#...", ".#...", ".###."),
    "]": (".###.", "...#.", "...#.", "...#.", "...#.", "...#.", ".###."),
    "<": ("...#.", "..#..", ".#...", "#....", ".#...", "..#..", "...#."),
    ">": (".#...", "..#..", "...#.", "....#", "...#.", "..#..", ".#..."),
    "*": (".....", "#.#.#", ".###.", "#####", ".###.", "#.#.#", "....."),
    "~": (".....", ".....", ".#...", "#.#.#", "...#.", ".....", "....."),
}

# Characters we expect in generated labels; lowercase is folded to upper.
SUPPORTED = set(GLYPHS)


def glyph_bitmap(ch: str, scale: int = 1) -> bytes:
    """Return an expanded binary bitmap (1 = ink) of one glyph.

    Layout: ``GLYPH_H*scale`` rows, ``GLYPH_W*scale`` columns, row-major.
    """
    rows = GLYPHS.get(ch.upper(), GLYPHS["?"])
    w = GLYPH_W * scale
    out = bytearray(w * GLYPH_H * scale)
    for ry, row in enumerate(rows):
        for cx, cell in enumerate(row):
            if cell == "#":
                for sy in range(scale):
                    for sx in range(scale):
                        x = cx * scale + sx
                        y = ry * scale + sy
                        out[y * w + x] = 1
    return bytes(out)


def text_size(text: str, scale: int, spacing: int = 1) -> tuple[int, int]:
    if not text:
        return 0, GLYPH_H * scale
    pitch = (GLYPH_W + spacing) * scale
    return len(text) * pitch - spacing * scale, GLYPH_H * scale


class Canvas:
    """Simple RGB24 frame buffer with rect / blit / text helpers."""

    def __init__(self, width: int, height: int, bg: tuple[int, int, int] = (0, 0, 0)):
        self.w = width
        self.h = height
        self.buf = bytearray(bytes(bg) * (width * height))

    def fill(self, color: tuple[int, int, int]) -> None:
        self.buf = bytearray(bytes(color) * (self.w * self.h))

    def fill_rect(self, x: int, y: int, w: int, h: int, color: tuple[int, int, int]) -> None:
        r, g, b = color
        x0, y0 = max(0, x), max(0, y)
        x1, y1 = min(self.w, x + w), min(self.h, y + h)
        if x1 <= x0 or y1 <= y0:
            return
        row = bytes((r, g, b)) * (x1 - x0)
        stride = self.w * 3
        for yy in range(y0, y1):
            start = (yy * self.w + x0) * 3
            self.buf[start:start + len(row)] = row

    def border(self, x: int, y: int, w: int, h: int, color: tuple[int, int, int], t: int = 2) -> None:
        self.fill_rect(x, y, w, t, color)
        self.fill_rect(x, y + h - t, w, t, color)
        self.fill_rect(x, y, t, h, color)
        self.fill_rect(x + w - t, y, t, h, color)

    def blit_rgb(self, data: bytes, x: int, y: int, w: int, h: int) -> None:
        """Blit an RGB24 buffer of size w*h*3 at (x, y), clipping."""
        if len(data) < w * h * 3:
            raise ValueError(f"blit data too short: {len(data)} < {w*h*3}")
        x0, y0 = max(0, x), max(0, y)
        x1, y1 = min(self.w, x + w), min(self.h, y + h)
        if x1 <= x0 or y1 <= y0:
            return
        stride_dst = self.w * 3
        stride_src = w * 3
        for yy in range(y0, y1):
            src_y = yy - y
            src_start = src_y * stride_src + (x0 - x) * 3
            dst_start = (yy * self.w + x0) * 3
            count = (x1 - x0) * 3
            self.buf[dst_start:dst_start + count] = data[src_start:src_start + count]

    def draw_text(
        self,
        x: int,
        y: int,
        text: str,
        scale: int = 2,
        color: tuple[int, int, int] = (255, 255, 255),
        spacing: int = 1,
    ) -> int:
        """Draw ASCII text; returns the width consumed."""
        r, g, b = color
        pitch = (GLYPH_W + spacing) * scale
        for ci, ch in enumerate(text):
            gx = x + ci * pitch
            rows = GLYPHS.get(ch.upper(), GLYPHS["?"])
            for ry, row in enumerate(rows):
                for cx, cell in enumerate(row):
                    if cell != "#":
                        continue
                    px = gx + cx * scale
                    py = y + ry * scale
                    self.fill_rect(px, py, scale, scale, (r, g, b))
        width, _ = text_size(text, scale, spacing)
        return width

    def draw_text_centered(
        self,
        cy: int,
        text: str,
        scale: int = 2,
        color: tuple[int, int, int] = (255, 255, 255),
        spacing: int = 1,
    ) -> None:
        width, hgt = text_size(text, scale, spacing)
        self.draw_text((self.w - width) // 2, cy - hgt // 2, text, scale, color, spacing)

    def rgb(self) -> bytes:
        return bytes(self.buf)


def _luminance_mask(rgb: bytes, w: int, h: int, threshold: int) -> bytearray:
    mask = bytearray(w * h)
    for i in range(w * h):
        r, g, b = rgb[i * 3], rgb[i * 3 + 1], rgb[i * 3 + 2]
        lum = (r * 299 + g * 587 + b * 114) // 1000
        mask[i] = 1 if lum >= threshold else 0
    return mask


def read_text(
    rgb: bytes,
    w: int,
    h: int,
    x: int,
    y: int,
    scale: int,
    max_chars: int = 64,
    spacing: int = 1,
    threshold: int = 110,
) -> str:
    """Read text previously drawn with :meth:`Canvas.draw_text`.

    Decodes a fixed character grid of ``max_chars`` cells starting at
    ``(x, y)``.  Binarises each cell and matches it against the font
    templates by Hamming distance, which tolerates H.264 compression.
    Cells outside the frame or beyond the glyph area stop the scan; blank
    cells decode as spaces.  Callers that know the expected string should
    pass its length (plus a small margin) and compare normalised output.
    """
    pitch = (GLYPH_W + spacing) * scale
    gh = GLYPH_H * scale
    cell_w = GLYPH_W * scale
    mask = _luminance_mask(rgb, w, h, threshold)
    result: list[str] = []
    for ci in range(max_chars):
        gx = x + ci * pitch
        if gx + cell_w > w or y + gh > h:
            break
        cell = bytearray(cell_w * gh)
        for ry in range(gh):
            src_row = (y + ry) * w + gx
            start = ry * cell_w
            for cx in range(cell_w):
                cell[start + cx] = mask[src_row + cx]
        best_ch, best_dist = "?", 10 ** 9
        for ch in GLYPHS:
            tmpl = glyph_bitmap(ch, scale)
            dist = 0
            for a, bm in zip(cell, tmpl):
                if a != bm:
                    dist += 1
            if dist < best_dist:
                best_dist, best_ch = dist, ch
        result.append(best_ch.upper())
    return "".join(result)


def mean_abs_diff(a: bytes, b: bytes) -> float:
    """Mean absolute channel difference between two equal-length RGB buffers."""
    if len(a) != len(b) or not a:
        raise ValueError("buffers must be non-empty and equal length")
    total = 0
    for x, y in zip(a, b):
        total += abs(x - y)
    return total / len(a)
