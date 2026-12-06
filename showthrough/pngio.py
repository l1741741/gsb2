"""Minimal, dependency-free grayscale PNG reader/writer.

Only non-interlaced grayscale PNG files with bit depth 8 or 16 are accepted.
That is deliberately narrow: archive scans in this workflow are grayscale and we
would rather reject an unexpected file than silently treat colour channels as
one channel.
"""

from __future__ import annotations

import binascii
import struct
import zlib
from pathlib import Path


class PNGError(ValueError):
    """Raised when an input is not a supported grayscale PNG."""


class PNGImage:
    """An in-memory grayscale image.

    Pixels are integer samples in the PNG's native bit depth (0..255 for 8-bit,
    0..65535 for 16-bit), one value per pixel, row-major.
    """

    __slots__ = ("width", "height", "bit_depth", "pixels", "source")

    def __init__(self, width, height, bit_depth, pixels, source=None):
        if width <= 0 or height <= 0:
            raise PNGError("PNG 尺寸必须为正")
        if bit_depth not in (8, 16):
            raise PNGError("只支持 8 位或 16 位灰度 PNG")
        if len(pixels) != width * height:
            raise PNGError("像素数量与图像尺寸不一致")
        self.width = int(width)
        self.height = int(height)
        self.bit_depth = int(bit_depth)
        self.pixels = pixels
        self.source = source

    @property
    def max_value(self):
        return 255 if self.bit_depth == 8 else 65535

    def at(self, x, y):
        return self.pixels[y * self.width + x]


_PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"


def _paeth(a, b, c):
    p = a + b - c
    pa = abs(p - a)
    pb = abs(p - b)
    pc = abs(p - c)
    if pa <= pb and pa <= pc:
        return a
    if pb <= pc:
        return b
    return c


def _unfilter(raw, width, height, bit_depth):
    """Undo PNG row filters and return a flat list of integer samples."""
    bytes_per_sample = 1 if bit_depth == 8 else 2
    bpp = bytes_per_sample
    row_bytes = width * bpp
    expected = height * (row_bytes + 1)
    if len(raw) != expected:
        raise PNGError(
            "PNG 数据长度不符合预期 (期望 %d, 实际 %d)" % (expected, len(raw))
        )

    out_rows = []
    prev = bytearray(row_bytes)
    pos = 0
    for _ in range(height):
        ftype = raw[pos]
        pos += 1
        scan = bytearray(raw[pos : pos + row_bytes])
        pos += row_bytes
        if ftype == 0:
            pass
        elif ftype == 1:  # Sub
            for i in range(bpp, row_bytes):
                scan[i] = (scan[i] + scan[i - bpp]) & 0xFF
        elif ftype == 2:  # Up
            for i in range(row_bytes):
                scan[i] = (scan[i] + prev[i]) & 0xFF
        elif ftype == 3:  # Average
            for i in range(row_bytes):
                left = scan[i - bpp] if i >= bpp else 0
                scan[i] = (scan[i] + ((left + prev[i]) >> 1)) & 0xFF
        elif ftype == 4:  # Paeth
            for i in range(row_bytes):
                left = scan[i - bpp] if i >= bpp else 0
                upper_left = prev[i - bpp] if i >= bpp else 0
                scan[i] = (
                    scan[i] + _paeth(left, prev[i], upper_left)
                ) & 0xFF
        else:
            raise PNGError("不支持的 PNG 行过滤类型: %d" % ftype)
        out_rows.append(scan)
        prev = scan

    pixels = []
    if bit_depth == 8:
        for row in out_rows:
            pixels.extend(row)
    else:
        for row in out_rows:
            pixels.extend(
                (row[i] << 8) | row[i + 1] for i in range(0, row_bytes, 2)
            )
    return pixels


def read_png(path):
    """Read a non-interlaced 8/16-bit grayscale PNG."""
    path = Path(path)
    try:
        data = path.read_bytes()
    except OSError as exc:
        raise PNGError("无法读取 PNG: %s (%s)" % (path, exc)) from exc

    if not data.startswith(_PNG_SIGNATURE):
        raise PNGError("%s 不是 PNG 文件" % path)

    pos = len(_PNG_SIGNATURE)
    ihdr = None
    idat_parts = []
    while pos < len(data):
        if pos + 8 > len(data):
            raise PNGError("%s PNG 块结构被截断" % path)
        length = struct.unpack(">I", data[pos : pos + 4])[0]
        tag = data[pos + 4 : pos + 8]
        body = data[pos + 8 : pos + 8 + length]
        crc_pos = pos + 8 + length
        if crc_pos + 4 > len(data):
            raise PNGError("%s PNG 块数据被截断" % path)
        crc = struct.unpack(">I", data[crc_pos : crc_pos + 4])[0]
        if (binascii.crc32(tag + body) & 0xFFFFFFFF) != crc:
            raise PNGError("%s PNG 块 %r CRC 校验失败" % (path, tag))
        pos = crc_pos + 4

        if tag == b"IHDR":
            if ihdr is not None:
                raise PNGError("%s 包含多个 IHDR" % path)
            if length != 13:
                raise PNGError("%s IHDR 长度不正确" % path)
            ihdr = struct.unpack(">IIBBBBB", body)
        elif tag == b"IDAT":
            idat_parts.append(body)
        elif tag == b"IEND":
            break

    if ihdr is None:
        raise PNGError("%s 缺少 IHDR" % path)
    width, height, bit_depth, color_type, compression, filter_method, interlace = ihdr

    if color_type != 0:
        raise PNGError(
            "%s 不是灰度 PNG (color type=%d)。本工具只接受灰度 PNG。"
            % (path, color_type)
        )
    if bit_depth not in (8, 16):
        raise PNGError(
            "%s 为 %d 位灰度；本工具只支持 8 位或 16 位。" % (path, bit_depth)
        )
    if compression != 0 or filter_method != 0:
        raise PNGError("%s 使用了不支持的 PNG 压缩/过滤方法" % path)
    if interlace != 0:
        raise PNGError("%s 为隔行扫描 PNG；请转换为非隔行 PNG。" % path)
    if not idat_parts:
        raise PNGError("%s 缺少 IDAT 数据" % path)

    try:
        raw = zlib.decompress(b"".join(idat_parts))
    except zlib.error as exc:
        raise PNGError("%s PNG 解压失败: %s" % (path, exc)) from exc

    pixels = _unfilter(raw, width, height, bit_depth)
    return PNGImage(width, height, bit_depth, pixels, source=str(path))


def _chunk(tag, body):
    return (
        struct.pack(">I", len(body))
        + tag
        + body
        + struct.pack(">I", binascii.crc32(tag + body) & 0xFFFFFFFF)
    )


def encode_png(image):
    """Encode a PNGImage as bytes (filter 0, non-interlaced, grayscale)."""
    bit_depth = image.bit_depth
    if bit_depth == 8:
        rows = [
            bytes(image.pixels[y * image.width : (y + 1) * image.width])
            for y in range(image.height)
        ]
    elif bit_depth == 16:
        max_value = image.max_value
        rows = []
        for y in range(image.height):
            row = bytearray()
            for value in image.pixels[y * image.width : (y + 1) * image.width]:
                if not 0 <= value <= max_value:
                    raise PNGError("16 位像素值超出范围: %r" % value)
                row += bytes((value >> 8, value & 0xFF))
            rows.append(bytes(row))
    else:
        raise PNGError("只支持 8 位或 16 位灰度 PNG")

    filtered = b"".join(b"\x00" + row for row in rows)
    ihdr = struct.pack(
        ">IIBBBBB", image.width, image.height, bit_depth, 0, 0, 0, 0
    )
    return (
        _PNG_SIGNATURE
        + _chunk(b"IHDR", ihdr)
        + _chunk(b"IDAT", zlib.compress(filtered, 6))
        + _chunk(b"IEND", b"")
    )


def write_png(path, image):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(encode_png(image))
    return path

