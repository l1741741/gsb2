"""Minimal dependency-free PNG reader/writer for 8/16-bit grayscale images.

Only the subset needed by nightstack is implemented: non-interlaced,
color type 0 (grayscale), bit depth 8 or 16.  Pixels are kept as plain
integers in a flat row-major list; no scaling or gamma conversion is
performed, so 16-bit values keep their linear sample counts.
"""

from __future__ import annotations

import struct
import zlib
from typing import List


class PNGError(ValueError):
    """Raised when a file is not a PNG this module can handle."""


class GrayImage:
    __slots__ = ("width", "height", "bit_depth", "pixels")

    def __init__(self, width: int, height: int, bit_depth: int, pixels: List[int]):
        if width <= 0 or height <= 0:
            raise PNGError("image dimensions must be positive")
        if bit_depth not in (8, 16):
            raise PNGError("only 8-bit and 16-bit grayscale PNGs are supported")
        if len(pixels) != width * height:
            raise PNGError("pixel count does not match dimensions")
        self.width = width
        self.height = height
        self.bit_depth = bit_depth
        self.pixels = pixels

    @property
    def max_value(self) -> int:
        return (1 << self.bit_depth) - 1

    def get(self, x: int, y: int) -> int:
        return self.pixels[y * self.width + x]


def _read_chunks(data: bytes):
    if data[:8] != b"\x89PNG\r\n\x1a\n":
        raise PNGError("not a PNG file")
    pos = 8
    while pos < len(data):
        if pos + 8 > len(data):
            raise PNGError("truncated PNG chunk header")
        length = struct.unpack(">I", data[pos : pos + 4])[0]
        ctype = data[pos + 4 : pos + 8]
        body_start = pos + 8
        body_end = body_start + length
        if body_end + 4 > len(data):
            raise PNGError("truncated PNG chunk %r" % ctype.decode("latin-1"))
        body = data[body_start:body_end]
        stored_crc = struct.unpack(">I", data[body_end : body_end + 4])[0]
        actual_crc = zlib.crc32(ctype + body) & 0xFFFFFFFF
        if stored_crc != actual_crc:
            raise PNGError("bad CRC for chunk %r" % ctype.decode("latin-1"))
        yield ctype, body
        pos = body_end + 4


def _paeth(a: int, b: int, c: int) -> int:
    p = a + b - c
    pa = abs(p - a)
    pb = abs(p - b)
    pc = abs(p - c)
    if pa <= pb and pa <= pc:
        return a
    if pb <= pc:
        return b
    return c


def _unfilter(raw: bytes, width: int, height: int, bpp: int) -> List[bytearray]:
    stride = width * bpp
    rows: List[bytearray] = []
    prev = bytearray(stride)
    pos = 0
    for _y in range(height):
        if pos >= len(raw):
            raise PNGError("not enough image data")
        ftype = raw[pos]
        pos += 1
        if pos + stride > len(raw):
            raise PNGError("not enough image data")
        row = bytearray(raw[pos : pos + stride])
        pos += stride
        if ftype == 0:
            pass
        elif ftype == 1:  # Sub
            for i in range(bpp, stride):
                row[i] = (row[i] + row[i - bpp]) & 0xFF
        elif ftype == 2:  # Up
            for i in range(stride):
                row[i] = (row[i] + prev[i]) & 0xFF
        elif ftype == 3:  # Average
            for i in range(stride):
                left = row[i - bpp] if i >= bpp else 0
                row[i] = (row[i] + ((left + prev[i]) >> 1)) & 0xFF
        elif ftype == 4:  # Paeth
            for i in range(stride):
                left = row[i - bpp] if i >= bpp else 0
                up = prev[i]
                upper_left = prev[i - bpp] if i >= bpp else 0
                row[i] = (row[i] + _paeth(left, up, upper_left)) & 0xFF
        else:
            raise PNGError("unknown PNG filter type %d" % ftype)
        rows.append(row)
        prev = row
    return rows


def read_gray(path: str) -> GrayImage:
    with open(path, "rb") as handle:
        data = handle.read()
    ihdr = None
    idat = bytearray()
    for ctype, body in _read_chunks(data):
        if ctype == b"IHDR":
            if ihdr is not None:
                raise PNGError("multiple IHDR chunks")
            if len(body) != 13:
                raise PNGError("bad IHDR length")
            ihdr = struct.unpack(">IIBBBBB", body)
        elif ctype == b"IDAT":
            idat.extend(body)
        elif ctype == b"IEND":
            break
    if ihdr is None:
        raise PNGError("missing IHDR chunk")
    if not idat:
        raise PNGError("missing IDAT chunk")
    width, height, bit_depth, color_type, compression, filter_method, interlace = ihdr
    if color_type != 0:
        raise PNGError(
            "expected grayscale (color type 0), got color type %d" % color_type
        )
    if bit_depth not in (8, 16):
        raise PNGError("only 8-bit and 16-bit grayscale PNGs are supported")
    if compression != 0 or filter_method != 0:
        raise PNGError("unsupported PNG compression or filter method")
    if interlace != 0:
        raise PNGError("interlaced PNGs are not supported")
    if width == 0 or height == 0:
        raise PNGError("empty image")
    try:
        raw = zlib.decompress(bytes(idat))
    except zlib.error as exc:
        raise PNGError("cannot decompress PNG image data: %s" % exc) from exc
    bpp = 2 if bit_depth == 16 else 1
    rows = _unfilter(raw, width, height, bpp)
    pixels: List[int] = []
    if bit_depth == 8:
        for row in rows:
            pixels.extend(row)
    else:
        for row in rows:
            pixels.extend(
                (row[2 * i] << 8) | row[2 * i + 1] for i in range(width)
            )
    return GrayImage(width, height, bit_depth, pixels)


def _chunk(ctype: bytes, body: bytes) -> bytes:
    return (
        struct.pack(">I", len(body))
        + ctype
        + body
        + struct.pack(">I", zlib.crc32(ctype + body) & 0xFFFFFFFF)
    )


def write_gray(
    path: str,
    width: int,
    height: int,
    bit_depth: int,
    pixels,
    compress_level: int = 9,
) -> None:
    """Write a non-interlaced grayscale PNG.

    ``pixels`` must be a flat sequence of width*height integers already in
    the target bit depth (0..255 for 8-bit, 0..65535 for 16-bit).
    """
    if bit_depth not in (8, 16):
        raise PNGError("only 8-bit and 16-bit grayscale PNGs are supported")
    if width <= 0 or height <= 0:
        raise PNGError("image dimensions must be positive")
    if len(pixels) != width * height:
        raise PNGError("pixel count does not match dimensions")
    limit = (1 << bit_depth) - 1
    rows = bytearray()
    if bit_depth == 8:
        for y in range(height):
            start = y * width
            row = pixels[start : start + width]
            rows.append(0)
            rows.extend(int(v) & 0xFF for v in row)
    else:
        for y in range(height):
            start = y * width
            rows.append(0)
            for v in pixels[start : start + width]:
                rows.extend(struct.pack(">H", int(v) & 0xFFFF))
    for v in pixels:
        if int(v) < 0 or int(v) > limit:
            raise PNGError("pixel value %r outside %d-bit range" % (v, bit_depth))
    ihdr = struct.pack(">IIBBBBB", width, height, bit_depth, 0, 0, 0, 0)
    payload = _chunk(b"IHDR", ihdr)
    payload += _chunk(b"IDAT", zlib.compress(bytes(rows), compress_level))
    payload += _chunk(b"IEND", b"")
    with open(path, "wb") as handle:
        handle.write(b"\x89PNG\r\n\x1a\n" + payload)
