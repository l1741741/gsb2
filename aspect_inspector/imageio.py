"""Dependency-free RGB image helpers: PNG encoding, rectangles and text.

Only the subset needed for evidence screenshots is implemented:
solid rectangles, rectangle outlines and 5x7 bitmap text.  PNG output uses
zlib (stdlib) with per-byte filter type 0, which every viewer accepts.
"""

from __future__ import annotations

import struct
import zlib
from dataclasses import dataclass
from pathlib import Path
from typing import Dict, Optional, Tuple

RGB = Tuple[int, int, int]


@dataclass
class Image:
    width: int
    height: int
    pixels: bytearray  # RGB row-major

    @classmethod
    def blank(cls, width: int, height: int, color: RGB = (0, 0, 0)) -> "Image":
        return cls(width, height, bytearray(bytes(color) * (width * height)))

    def put(self, x: int, y: int, color: RGB) -> None:
        if 0 <= x < self.width and 0 <= y < self.height:
            off = (y * self.width + x) * 3
            self.pixels[off:off + 3] = bytes(color)

    def fill_rect(self, x0: int, y0: int, x1: int, y1: int, color: RGB) -> None:
        # Clip each edge *before* touching pixels so an out-of-canvas rect
        # can never paint back across in-bounds rows/columns.
        x0 = max(0, min(x0, self.width))
        x1 = max(0, min(x1, self.width))
        y0 = max(0, min(y0, self.height))
        y1 = max(0, min(y1, self.height))
        if x1 <= x0 or y1 <= y0:
            return
        stripe = bytes(color) * (x1 - x0)
        for y in range(y0, y1):
            off = (y * self.width + x0) * 3
            self.pixels[off:off + len(stripe)] = stripe

    def outline_rect(self, x0: int, y0: int, x1: int, y1: int,
                     color: RGB, thickness: int = 2,
                     outline: Optional[RGB] = None) -> None:
        """Draw a box outline; optional dark halo keeps it visible on any bg."""
        if outline is not None:
            self.outline_rect(x0 - 1, y0 - 1, x1 + 1, y1 + 1,
                              outline, thickness=1)
        self.fill_rect(x0, y0, x1, y0 + thickness, color)
        self.fill_rect(x0, y1 - thickness, x1, y1, color)
        self.fill_rect(x0, y0, x0 + thickness, y1, color)
        self.fill_rect(x1 - thickness, y0, x1, y1, color)

    def text(self, x: int, y: int, value: str, color: RGB,
             scale: int = 1) -> int:
        """Draw text and return the x position after it."""
        cursor = x
        for ch in value:
            glyph = FONT.get(ch.upper(), FONT["?"])
            for gy, row_bits in enumerate(glyph):
                for gx in range(5):
                    if row_bits & (1 << (4 - gx)):
                        self.fill_rect(cursor + gx * scale, y + gy * scale,
                                       cursor + (gx + 1) * scale,
                                       y + (gy + 1) * scale, color)
            cursor += 6 * scale
        return cursor

    def text_width(self, value: str, scale: int = 1) -> int:
        return max(0, len(value) * 6 * scale - scale)

    def save_png(self, path: Path) -> None:
        path = Path(path)
        path.parent.mkdir(parents=True, exist_ok=True)
        raw = bytearray()
        stride = self.width * 3
        for y in range(self.height):
            raw.append(0)  # filter: none
            raw.extend(self.pixels[y * stride:(y + 1) * stride])
        compressed = zlib.compress(bytes(raw), 9)

        def chunk(tag: bytes, payload: bytes) -> bytes:
            crc = zlib.crc32(tag + payload) & 0xFFFFFFFF
            return struct.pack(">I", len(payload)) + tag + payload + struct.pack(">I", crc)

        ihdr = struct.pack(">IIBBBBB", self.width, self.height, 8, 2, 0, 0, 0)
        png = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr)
        png += chunk(b"IDAT", compressed) + chunk(b"IEND", b"")
        path.write_bytes(png)


def hstack(left: Image, right: Image, gap: int = 12, bg: RGB = (24, 24, 24)) -> Image:
    """Place two images side by side, padding differing heights with ``bg``."""
    h = max(left.height, right.height)
    out = Image.blank(left.width + gap + right.width, h, bg)

    def paste(dst: Image, src: Image, x_off: int) -> None:
        row_bytes = src.width * 3
        for y in range(src.height):
            src_off = y * row_bytes
            dst_off = (y * dst.width + x_off) * 3
            dst.pixels[dst_off:dst_off + row_bytes] = src.pixels[src_off:src_off + row_bytes]

    paste(out, left, 0)
    paste(out, right, left.width + gap)
    return out


def vstack(top: Image, bottom: Image, gap: int = 8, bg: RGB = (24, 24, 24)) -> Image:
    """Stack two images vertically, padding differing widths with ``bg``."""
    w = max(top.width, bottom.width)
    out = Image.blank(w, top.height + gap + bottom.height, bg)

    def paste(dst: Image, src: Image, y_off: int) -> None:
        row_bytes = src.width * 3
        for y in range(src.height):
            src_off = y * row_bytes
            dst_off = ((y + y_off) * dst.width) * 3
            dst.pixels[dst_off:dst_off + row_bytes] = src.pixels[src_off:src_off + row_bytes]

    paste(out, top, 0)
    paste(out, bottom, top.height + gap)
    return out


# Minimal 5x7 bitmap font (column-row bit encoding, MSB = leftmost column).
FONT: Dict[str, Tuple[int, ...]] = {
    "0": (0x0E, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0E),
    "1": (0x04, 0x0C, 0x04, 0x04, 0x04, 0x04, 0x0E),
    "2": (0x0E, 0x11, 0x01, 0x02, 0x04, 0x08, 0x1F),
    "3": (0x1F, 0x02, 0x04, 0x02, 0x01, 0x11, 0x0E),
    "4": (0x02, 0x06, 0x0A, 0x12, 0x1F, 0x02, 0x02),
    "5": (0x1F, 0x10, 0x1E, 0x01, 0x01, 0x11, 0x0E),
    "6": (0x06, 0x08, 0x10, 0x1E, 0x11, 0x11, 0x0E),
    "7": (0x1F, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08),
    "8": (0x0E, 0x11, 0x11, 0x0E, 0x11, 0x11, 0x0E),
    "9": (0x0E, 0x11, 0x11, 0x0F, 0x01, 0x02, 0x0C),
    "A": (0x0E, 0x11, 0x11, 0x1F, 0x11, 0x11, 0x11),
    "B": (0x1E, 0x11, 0x11, 0x1E, 0x11, 0x11, 0x1E),
    "C": (0x0E, 0x11, 0x10, 0x10, 0x10, 0x11, 0x0E),
    "D": (0x1C, 0x12, 0x11, 0x11, 0x11, 0x12, 0x1C),
    "E": (0x1F, 0x10, 0x10, 0x1E, 0x10, 0x10, 0x1F),
    "F": (0x1F, 0x10, 0x10, 0x1E, 0x10, 0x10, 0x10),
    "G": (0x0E, 0x11, 0x10, 0x17, 0x11, 0x11, 0x0F),
    "H": (0x11, 0x11, 0x11, 0x1F, 0x11, 0x11, 0x11),
    "I": (0x0E, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0E),
    "J": (0x07, 0x02, 0x02, 0x02, 0x02, 0x12, 0x0C),
    "K": (0x11, 0x12, 0x14, 0x18, 0x14, 0x12, 0x11),
    "L": (0x10, 0x10, 0x10, 0x10, 0x10, 0x10, 0x1F),
    "M": (0x11, 0x1B, 0x15, 0x15, 0x11, 0x11, 0x11),
    "N": (0x11, 0x19, 0x15, 0x13, 0x11, 0x11, 0x11),
    "O": (0x0E, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0E),
    "P": (0x1E, 0x11, 0x11, 0x1E, 0x10, 0x10, 0x10),
    "Q": (0x0E, 0x11, 0x11, 0x11, 0x15, 0x12, 0x0D),
    "R": (0x1E, 0x11, 0x11, 0x1E, 0x14, 0x12, 0x11),
    "S": (0x0F, 0x10, 0x10, 0x0E, 0x01, 0x01, 0x1E),
    "T": (0x1F, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04),
    "U": (0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0E),
    "V": (0x11, 0x11, 0x11, 0x11, 0x11, 0x0A, 0x04),
    "W": (0x11, 0x11, 0x11, 0x15, 0x15, 0x1B, 0x11),
    "X": (0x11, 0x11, 0x0A, 0x04, 0x0A, 0x11, 0x11),
    "Y": (0x11, 0x11, 0x0A, 0x04, 0x04, 0x04, 0x04),
    "Z": (0x1F, 0x01, 0x02, 0x04, 0x08, 0x10, 0x1F),
    " ": (0, 0, 0, 0, 0, 0, 0),
    ":": (0, 0, 0x04, 0, 0, 0x04, 0),
    ".": (0, 0, 0, 0, 0, 0, 0x04),
    "-": (0, 0, 0, 0, 0x1F, 0, 0),
    "_": (0, 0, 0, 0, 0, 0, 0x1F),
    "/": (0x01, 0x02, 0x02, 0x04, 0x08, 0x08, 0x10),
    "?": (0x0E, 0x11, 0x01, 0x02, 0x04, 0x00, 0x04),
    "%": (0x19, 0x1A, 0x02, 0x04, 0x08, 0x0B, 0x13),
    "(": (0x02, 0x04, 0x08, 0x08, 0x08, 0x04, 0x02),
    ")": (0x08, 0x04, 0x02, 0x02, 0x02, 0x04, 0x08),
    "=": (0, 0, 0x1F, 0, 0x1F, 0),
    "+": (0, 0, 0x04, 0x0E, 0x1F, 0x0E, 0x04),
}
