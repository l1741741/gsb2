"""Minimal, dependency-free PNG reader/writer used by the mural compositor.

Only what the compositor needs is supported:

* non-interlaced 8-bit images;
* RGB (colour type 2) for base/patch/output images;
* grayscale (colour type 0) for masks, plus palette input for convenience.

Anything else is rejected with a clear ``PNGError`` instead of being silently
reinterpreted.  This keeps the command reproducible on a stock Python 3
install with no Pillow/numpy requirement.
"""

from __future__ import annotations

import struct
import zlib
from dataclasses import dataclass
from pathlib import Path

PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"


class PNGError(ValueError):
    """Raised when a PNG cannot be decoded by this small implementation."""


@dataclass(frozen=True)
class RGBImage:
    width: int
    height: int
    data: bytes  # row-major RGB, 3 bytes per pixel

    def pixel(self, x: int, y: int) -> tuple[int, int, int]:
        offset = (y * self.width + x) * 3
        return tuple(self.data[offset:offset + 3])  # type: ignore[return-value]

    def __post_init__(self) -> None:
        expected = self.width * self.height * 3
        if self.width <= 0 or self.height <= 0:
            raise ValueError("image dimensions must be positive")
        if len(self.data) != expected:
            raise ValueError(f"expected {expected} RGB bytes, got {len(self.data)}")


@dataclass(frozen=True)
class GrayImage:
    width: int
    height: int
    data: bytes  # row-major grayscale, 1 byte per pixel

    def __post_init__(self) -> None:
        expected = self.width * self.height
        if self.width <= 0 or self.height <= 0:
            raise ValueError("image dimensions must be positive")
        if len(self.data) != expected:
            raise ValueError(f"expected {expected} gray bytes, got {len(self.data)}")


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


def _unfilter(raw: bytes, width: int, height: int, channels: int) -> bytes:
    stride = width * channels
    bpp = channels
    if len(raw) != height * (stride + 1):
        raise PNGError("decompressed image data has the wrong length")
    result = bytearray(height * stride)
    previous = bytearray(stride)
    position = 0
    for y in range(height):
        filter_type = raw[position]
        position += 1
        line = bytearray(raw[position:position + stride])
        position += stride
        if filter_type == 0:
            pass
        elif filter_type == 1:  # Sub
            for i in range(stride):
                left = line[i - bpp] if i >= bpp else 0
                line[i] = (line[i] + left) & 0xFF
        elif filter_type == 2:  # Up
            for i in range(stride):
                line[i] = (line[i] + previous[i]) & 0xFF
        elif filter_type == 3:  # Average
            for i in range(stride):
                left = line[i - bpp] if i >= bpp else 0
                line[i] = (line[i] + ((left + previous[i]) >> 1)) & 0xFF
        elif filter_type == 4:  # Paeth
            for i in range(stride):
                left = line[i - bpp] if i >= bpp else 0
                upper_left = previous[i - bpp] if i >= bpp else 0
                line[i] = (line[i] + _paeth(left, previous[i], upper_left)) & 0xFF
        else:
            raise PNGError(f"unsupported PNG filter type {filter_type}")
        result[y * stride:(y + 1) * stride] = line
        previous = line
    return bytes(result)


def _parse_chunks(path: Path) -> tuple[dict, list[bytes]]:
    blob = path.read_bytes()
    if not blob.startswith(PNG_SIGNATURE):
        raise PNGError(f"{path}: not a PNG file")
    position = len(PNG_SIGNATURE)
    header: dict | None = None
    idat: list[bytes] = []
    palette = b""
    while position < len(blob):
        if position + 8 > len(blob):
            raise PNGError(f"{path}: truncated chunk header")
        length = struct.unpack(">I", blob[position:position + 4])[0]
        chunk_type = blob[position + 4:position + 8]
        payload_start = position + 8
        payload_end = payload_start + length
        if payload_end + 4 > len(blob):
            raise PNGError(f"{path}: truncated chunk payload")
        payload = blob[payload_start:payload_end]
        stored_crc = struct.unpack(">I", blob[payload_end:payload_end + 4])[0]
        actual_crc = zlib.crc32(chunk_type + payload) & 0xFFFFFFFF
        if stored_crc != actual_crc:
            raise PNGError(f"{path}: CRC mismatch in {chunk_type.decode('latin-1')}")
        if chunk_type == b"IHDR":
            if length != 13:
                raise PNGError(f"{path}: malformed IHDR")
            header = {
                "width": struct.unpack(">I", payload[0:4])[0],
                "height": struct.unpack(">I", payload[4:8])[0],
                "bit_depth": payload[8],
                "color_type": payload[9],
                "compression": payload[10],
                "filter": payload[11],
                "interlace": payload[12],
            }
        elif chunk_type == b"PLTE":
            palette = payload
        elif chunk_type == b"IDAT":
            idat.append(payload)
        elif chunk_type == b"IEND":
            break
        position = payload_end + 4
    if header is None:
        raise PNGError(f"{path}: missing IHDR")
    if not idat:
        raise PNGError(f"{path}: missing IDAT")
    return header, idat, palette


def _read_pixels(path: Path) -> tuple[int, int, int, bytes, bytes]:
    header, idat, palette = _parse_chunks(path)
    width = header["width"]
    height = header["height"]
    if header["bit_depth"] != 8:
        raise PNGError(
            f"{path}: only 8-bit PNGs are supported (found {header['bit_depth']}-bit)")
    if header["compression"] != 0:
        raise PNGError(f"{path}: unsupported compression method")
    if header["filter"] != 0:
        raise PNGError(f"{path}: unsupported filter method")
    if header["interlace"] != 0:
        raise PNGError(f"{path}: interlaced PNGs are not supported")
    color_type = header["color_type"]
    if color_type not in (0, 2, 3):
        if color_type == 4:
            raise PNGError(f"{path}: grayscale+alpha is not supported; export grayscale")
        if color_type == 6:
            raise PNGError(f"{path}: RGBA is not supported; export RGB")
        raise PNGError(f"{path}: unsupported PNG colour type {color_type}")
    channels = {0: 1, 2: 3, 3: 1}[color_type]
    raw = zlib.decompress(b"".join(idat))
    pixels = _unfilter(raw, width, height, channels)
    return width, height, color_type, pixels, palette


def read_rgb(path: str | Path) -> RGBImage:
    """Read an 8-bit RGB PNG.  Palette PNGs are expanded to RGB."""
    path = Path(path)
    width, height, color_type, pixels, palette = _read_pixels(path)
    if color_type == 2:
        return RGBImage(width, height, pixels)
    if color_type == 3:
        if len(palette) % 3 != 0:
            raise PNGError(f"{path}: malformed PLTE")
        entries = palette
        output = bytearray(width * height * 3)
        for i, index in enumerate(pixels):
            if index * 3 + 3 > len(entries):
                raise PNGError(f"{path}: palette index out of range")
            output[i * 3:i * 3 + 3] = entries[index * 3:index * 3 + 3]
        return RGBImage(width, height, bytes(output))
    raise PNGError(
        f"{path}: expected an RGB PNG (colour type 2); grayscale is only accepted for masks")


def read_gray(path: str | Path) -> GrayImage:
    """Read an 8-bit grayscale PNG for use as a mask."""
    path = Path(path)
    width, height, color_type, pixels, _ = _read_pixels(path)
    if color_type == 0:
        return GrayImage(width, height, pixels)
    raise PNGError(
        f"{path}: expected an 8-bit grayscale PNG (colour type 0) for the mask; "
        f"found colour type {color_type}")


def _chunk(chunk_type: bytes, payload: bytes) -> bytes:
    crc = zlib.crc32(chunk_type + payload) & 0xFFFFFFFF
    return struct.pack(">I", len(payload)) + chunk_type + payload + struct.pack(">I", crc)


def _write_png(path: Path, width: int, height: int, color_type: int, pixels: bytes) -> None:
    channels = 3 if color_type == 2 else 1
    stride = width * channels
    if len(pixels) != width * height * channels:
        raise ValueError("pixel buffer length does not match dimensions")
    scanlines = bytearray(height * (stride + 1))
    for y in range(height):
        target = y * (stride + 1)
        scanlines[target] = 0  # filter: none
        scanlines[target + 1:target + 1 + stride] = pixels[y * stride:(y + 1) * stride]
    header = struct.pack(">IIBBBBB", width, height, 8, color_type, 0, 0, 0)
    payload = (
        PNG_SIGNATURE
        + _chunk(b"IHDR", header)
        + _chunk(b"IDAT", zlib.compress(bytes(scanlines), 6))
        + _chunk(b"IEND", b"")
    )
    path.write_bytes(payload)


def write_rgb(path: str | Path, image: RGBImage) -> None:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    _write_png(path, image.width, image.height, 2, image.data)


def write_gray(path: str | Path, image: GrayImage) -> None:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    _write_png(path, image.width, image.height, 0, image.data)
