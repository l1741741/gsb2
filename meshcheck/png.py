"""Minimal PNG encode/decode using only the standard library.

Supports non-interlaced 8-bit grayscale/RGB/RGBA PNGs, which is what this
tool's preview and fixtures produce and what most exported textures use.
"""

from __future__ import annotations

import binascii
import struct
import zlib
from pathlib import Path

PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"

COLOR_CHANNELS = {0: 1, 2: 3, 4: 2, 6: 4}


def _chunk(kind: bytes, payload: bytes) -> bytes:
    return (
        struct.pack(">I", len(payload))
        + kind
        + payload
        + struct.pack(">I", binascii.crc32(kind + payload) & 0xFFFFFFFF)
    )


def write_png(path: str | Path, width: int, height: int, pixels: bytes,
              alpha: bool = True) -> None:
    """Write an RGB or RGBA image from a raw byte buffer."""
    color_type = 6 if alpha else 2
    channels = 4 if alpha else 3
    expected = width * height * channels
    if len(pixels) != expected:
        raise ValueError(f"expected {expected} bytes, got {len(pixels)}")
    stride = width * channels
    filtered = bytearray()
    for row in range(height):
        filtered.append(0)  # filter type "None"
        filtered.extend(pixels[row * stride:(row + 1) * stride])
    header = struct.pack(">IIBBBBB", width, height, 8, color_type, 0, 0, 0)
    payload = (
        PNG_SIGNATURE
        + _chunk(b"IHDR", header)
        + _chunk(b"IDAT", zlib.compress(bytes(filtered), 9))
        + _chunk(b"IEND", b"")
    )
    Path(path).write_bytes(payload)


def _paeth(a: int, b: int, c: int) -> int:
    p = a + b - c
    pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
    if pa <= pb and pa <= pc:
        return a
    if pb <= pc:
        return b
    return c


def _unfilter(data: bytes, width: int, height: int, channels: int) -> bytearray:
    stride = width * channels
    out = bytearray(height * stride)
    previous = bytearray(stride)
    offset = 0
    for row in range(height):
        filter_type = data[offset]
        offset += 1
        current = bytearray(data[offset:offset + stride])
        offset += stride
        if filter_type == 0:
            pass
        elif filter_type == 1:  # Sub
            for i in range(channels, stride):
                current[i] = (current[i] + current[i - channels]) & 0xFF
        elif filter_type == 2:  # Up
            for i in range(stride):
                current[i] = (current[i] + previous[i]) & 0xFF
        elif filter_type == 3:  # Average
            for i in range(stride):
                left = current[i - channels] if i >= channels else 0
                current[i] = (current[i] + (left + previous[i]) // 2) & 0xFF
        elif filter_type == 4:  # Paeth
            for i in range(stride):
                left = current[i - channels] if i >= channels else 0
                upper_left = previous[i - channels] if i >= channels else 0
                current[i] = (current[i] + _paeth(left, previous[i], upper_left)) & 0xFF
        else:
            raise ValueError(f"unsupported PNG filter type {filter_type}")
        out[row * stride:(row + 1) * stride] = current
        previous = current
    return out


def read_png(path: str | Path) -> tuple[int, int, list[tuple[int, int, int, int]]]:
    """Read a PNG, returning RGBA rows flattened into a list."""
    data = Path(path).read_bytes()
    if not data.startswith(PNG_SIGNATURE):
        raise ValueError("not a PNG file")
    offset = len(PNG_SIGNATURE)
    width = height = bit_depth = color_type = interlace = None
    idat = bytearray()
    while offset < len(data):
        length = struct.unpack(">I", data[offset:offset + 4])[0]
        kind = data[offset + 4:offset + 8]
        payload = data[offset + 8:offset + 8 + length]
        offset += 12 + length
        if kind == b"IHDR":
            width, height, bit_depth, color_type, _, _, interlace = struct.unpack(">IIBBBBB", payload)
        elif kind == b"IDAT":
            idat.extend(payload)
        elif kind == b"IEND":
            break
    if width is None:
        raise ValueError("PNG missing IHDR")
    if bit_depth != 8 or interlace != 0 or color_type not in COLOR_CHANNELS:
        raise ValueError("only 8-bit non-interlaced grayscale/RGB/RGBA PNGs are supported")
    channels = COLOR_CHANNELS[color_type]
    raw = _unfilter(zlib.decompress(bytes(idat)), width, height, channels)
    pixels: list[tuple[int, int, int, int]] = []
    for i in range(width * height):
        base = i * channels
        if color_type == 0:
            g = raw[base]
            pixels.append((g, g, g, 255))
        elif color_type == 2:
            pixels.append((raw[base], raw[base + 1], raw[base + 2], 255))
        elif color_type == 4:
            g, a = raw[base], raw[base + 1]
            pixels.append((g, g, g, a))
        else:
            pixels.append((raw[base], raw[base + 1], raw[base + 2], raw[base + 3]))
    return width, height, pixels
