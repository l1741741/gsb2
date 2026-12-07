"""Minimal dependency-free PNG codec for linear grayscale images.

Only the subset the proofing pipeline needs is supported:

* color type 0 (grayscale), bit depth 8 or 16
* single IDAT stream (multiple IDAT chunks are concatenated on read)
* no interlacing
* all five PNG row filters on read; filter type 0 (None) on write

Pixels live in an :class:`array.array` of native unsigned integers
(``B`` for 8-bit, ``H`` for 16-bit) so large images stay compact.
"""

from __future__ import annotations

import array
import struct
import sys
import zlib

_SUPPORTED_BIT_DEPTHS = (8, 16)
_PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"


class PngError(ValueError):
    """Raised when a PNG file is malformed or uses an unsupported subset."""


class GrayImage:
    """A single-channel grayscale image with integer samples."""

    __slots__ = ("width", "height", "bit_depth", "samples")

    def __init__(self, width, height, bit_depth, samples=None):
        if bit_depth not in _SUPPORTED_BIT_DEPTHS:
            raise PngError(f"unsupported bit depth: {bit_depth}")
        if width <= 0 or height <= 0:
            raise PngError("image dimensions must be positive")
        self.width = int(width)
        self.height = int(height)
        self.bit_depth = int(bit_depth)
        typecode = "B" if bit_depth == 8 else "H"
        if samples is None:
            self.samples = array.array(typecode, [0]) * (width * height)
        else:
            if len(samples) != width * height:
                raise PngError("sample count does not match dimensions")
            self.samples = array.array(typecode, samples)

    @property
    def max_value(self):
        """The largest representable sample value (255 or 65535)."""
        return (1 << self.bit_depth) - 1

    def index(self, x, y):
        return y * self.width + x

    def get(self, x, y):
        return self.samples[self.index(x, y)]

    def set(self, x, y, value):
        self.samples[self.index(x, y)] = value


def _chunk(chunk_type, data):
    return (
        struct.pack(">I", len(data))
        + chunk_type
        + data
        + struct.pack(">I", zlib.crc32(chunk_type + data) & 0xFFFFFFFF)
    )


def _iter_chunks(blob):
    pos = len(_PNG_SIGNATURE)
    while pos < len(blob):
        if pos + 8 > len(blob):
            raise PngError("truncated chunk header")
        length = struct.unpack(">I", blob[pos:pos + 4])[0]
        chunk_type = blob[pos + 4:pos + 8]
        start = pos + 8
        end = start + length
        if end + 4 > len(blob):
            raise PngError("truncated chunk data")
        data = blob[start:end]
        stored_crc = struct.unpack(">I", blob[end:end + 4])[0]
        if zlib.crc32(chunk_type + data) & 0xFFFFFFFF != stored_crc:
            raise PngError(f"CRC mismatch in {chunk_type!r} chunk")
        yield chunk_type, data
        pos = end + 4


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


def _unfilter(raw, width, height, bytes_per_pixel):
    stride = width * bytes_per_pixel
    out = bytearray(stride * height)
    prev_row = bytes(stride)
    pos = 0
    for row_index in range(height):
        filter_type = raw[pos]
        pos += 1
        row = bytearray(raw[pos:pos + stride])
        pos += stride
        if len(row) != stride:
            raise PngError("truncated image data")
        if filter_type == 0:  # None
            pass
        elif filter_type == 1:  # Sub
            for i in range(bytes_per_pixel, stride):
                row[i] = (row[i] + row[i - bytes_per_pixel]) & 0xFF
        elif filter_type == 2:  # Up
            for i in range(stride):
                row[i] = (row[i] + prev_row[i]) & 0xFF
        elif filter_type == 3:  # Average
            for i in range(stride):
                left = row[i - bytes_per_pixel] if i >= bytes_per_pixel else 0
                row[i] = (row[i] + ((left + prev_row[i]) >> 1)) & 0xFF
        elif filter_type == 4:  # Paeth
            for i in range(stride):
                left = row[i - bytes_per_pixel] if i >= bytes_per_pixel else 0
                up_left = (
                    prev_row[i - bytes_per_pixel]
                    if i >= bytes_per_pixel
                    else 0
                )
                row[i] = (
                    row[i] + _paeth(left, prev_row[i], up_left)
                ) & 0xFF
        else:
            raise PngError(f"unknown row filter: {filter_type}")
        out[row_index * stride:(row_index + 1) * stride] = row
        prev_row = bytes(row)
    return bytes(out)


def read_png(path):
    """Read an 8-bit or 16-bit grayscale PNG into a :class:`GrayImage`."""
    with open(path, "rb") as handle:
        blob = handle.read()
    if not blob.startswith(_PNG_SIGNATURE):
        raise PngError(f"{path}: not a PNG file")

    width = height = bit_depth = color_type = None
    interlace = 0
    idat = bytearray()
    for chunk_type, data in _iter_chunks(blob):
        if chunk_type == b"IHDR":
            (
                width,
                height,
                bit_depth,
                color_type,
                compression,
                filter_method,
                interlace,
            ) = struct.unpack(">IIBBBBB", data)
            if color_type != 0:
                raise PngError(
                    f"{path}: only grayscale (color type 0) is supported, "
                    f"got {color_type}"
                )
            if bit_depth not in _SUPPORTED_BIT_DEPTHS:
                raise PngError(
                    f"{path}: unsupported bit depth {bit_depth}"
                )
            if compression != 0 or filter_method != 0:
                raise PngError(f"{path}: unsupported compression/filter")
        elif chunk_type == b"IDAT":
            idat.extend(data)

    if width is None:
        raise PngError(f"{path}: missing IHDR chunk")
    if interlace != 0:
        raise PngError(f"{path}: interlaced PNGs are not supported")

    try:
        raw = zlib.decompress(bytes(idat))
    except zlib.error as exc:
        raise PngError(f"{path}: cannot decompress image data: {exc}") from exc

    bytes_per_pixel = bit_depth // 8
    pixels_bytes = _unfilter(raw, width, height, bytes_per_pixel)

    if bit_depth == 8:
        samples = array.array("B", pixels_bytes)
    else:
        samples = array.array("H")
        samples.frombytes(pixels_bytes)
        if sys.byteorder == "little":
            samples.byteswap()  # PNG stores 16-bit samples big-endian
    return GrayImage(width, height, bit_depth, samples)


def write_png(path, image):
    """Write a :class:`GrayImage` as an 8-bit or 16-bit grayscale PNG."""
    if not isinstance(image, GrayImage):
        raise TypeError("write_png expects a GrayImage")
    bit_depth = image.bit_depth
    bytes_per_pixel = bit_depth // 8
    stride = image.width * bytes_per_pixel

    if bit_depth == 8:
        pixel_bytes = bytes(image.samples)
    else:
        buf = array.array("H", image.samples)
        if sys.byteorder == "little":
            buf.byteswap()
        pixel_bytes = buf.tobytes()

    raw = bytearray()
    for row in range(image.height):
        start = row * stride
        raw.append(0)  # filter type None
        raw.extend(pixel_bytes[start:start + stride])

    ihdr = struct.pack(
        ">IIBBBBB",
        image.width,
        image.height,
        bit_depth,
        0,  # color type grayscale
        0,
        0,
        0,
    )
    # Declare a linear transfer curve (gamma = 1.0). The samples are linear
    # light measurements, so viewers must not assume an sRGB tone curve.
    gama = struct.pack(">I", 100000)
    payload = (
        _PNG_SIGNATURE
        + _chunk(b"IHDR", ihdr)
        + _chunk(b"gAMA", gama)
        + _chunk(b"IDAT", zlib.compress(bytes(raw), 9))
        + _chunk(b"IEND", b"")
    )
    with open(path, "wb") as handle:
        handle.write(payload)

