"""Dependency-free PNG reader/writer used by the tile tool.

Only what the tool needs is implemented: non-interlaced and Adam7 images with
colour types 0/2/3/4/6, bit depths 1/2/4/8/16, `tRNS`, and the five standard
scanline filters.  The writer emits non-interlaced 8-bit or 16-bit RGB/RGBA
(the same storage depth as the decoded source) with filter type 0.

Decoded pixels are always exposed as RGBA with four channels.  Samples keep
their *native* range: 0..255 for 8-bit sources, 0..65535 for 16-bit sources.
Keeping the native range means a level-0 tile round-trips byte-for-byte, and
generated levels compare exactly against each other without quantisation
noise.
"""

from __future__ import annotations

import array
import struct
import sys
import zlib

PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"


class PngError(ValueError):
    """Raised for malformed or unsupported PNG data."""


class Image:
    """An RGBA image with native-depth samples.

    ``pixels`` is a flat ``array('H')`` of ``width * height * 4`` values in
    RGBA order.  ``has_alpha`` only affects how the image is written back as
    PNG: an opaque source stays RGB, an alpha-bearing source stays RGBA.
    """

    __slots__ = ("width", "height", "bit_depth", "has_alpha", "pixels")

    def __init__(self, width, height, bit_depth, has_alpha, pixels):
        if width <= 0 or height <= 0:
            raise ValueError("image dimensions must be positive")
        if bit_depth not in (8, 16):
            raise ValueError("bit_depth must be 8 or 16")
        expected = width * height * 4
        if len(pixels) != expected:
            raise ValueError("pixel buffer has the wrong length")
        self.width = width
        self.height = height
        self.bit_depth = bit_depth
        self.has_alpha = bool(has_alpha)
        self.pixels = pixels

    @property
    def maxval(self):
        return 255 if self.bit_depth == 8 else 65535

    def pixel(self, x, y):
        base = (y * self.width + x) * 4
        return tuple(self.pixels[base : base + 4])

    def new_buffer(self):
        return array.array("H", bytes(self.width * self.height * 8))

    def __repr__(self):  # pragma: no cover - debugging aid
        return (
            f"Image({self.width}x{self.height}, {self.bit_depth}-bit, "
            f"alpha={self.has_alpha})"
        )


# ---------------------------------------------------------------------------
# Reading


def read_png(path):
    """Decode ``path`` and return an :class:`Image`."""
    try:
        with open(path, "rb") as handle:
            data = handle.read()
    except OSError:
        raise
    return decode_png(data, source=path)


def decode_png(data, source="<bytes>"):
    if len(data) < 8 or data[:8] != PNG_SIGNATURE:
        raise PngError(f"{source}: not a PNG file")
    pos = 8
    header = None
    palette = None
    trns = bytearray()
    idat = []
    saw_end = False
    while pos < len(data):
        if pos + 8 > len(data):
            raise PngError(f"{source}: truncated chunk header")
        length = struct.unpack(">I", data[pos : pos + 4])[0]
        kind = data[pos + 4 : pos + 8]
        body_start = pos + 8
        body_end = body_start + length
        if body_end + 4 > len(data):
            raise PngError(f"{source}: truncated {kind.decode('latin-1')} chunk")
        body = data[body_start:body_end]
        crc = struct.unpack(">I", data[body_end : body_end + 4])[0]
        if zlib.crc32(kind + body) & 0xFFFFFFFF != crc:
            raise PngError(f"{source}: CRC mismatch in {kind.decode('latin-1')} chunk")
        pos = body_end + 4
        if kind == b"IHDR":
            if header is not None:
                raise PngError(f"{source}: duplicate IHDR")
            header = _parse_ihdr(body, source)
        elif kind == b"PLTE":
            if len(body) % 3:
                raise PngError(f"{source}: malformed PLTE chunk")
            palette = body
        elif kind == b"tRNS":
            trns = bytearray(body)
        elif kind == b"IDAT":
            idat.append(body)
        elif kind == b"IEND":
            saw_end = True
            break

    if header is None:
        raise PngError(f"{source}: missing IHDR")
    if not idat:
        raise PngError(f"{source}: missing IDAT")
    if not saw_end:
        raise PngError(f"{source}: missing IEND")

    width, height, bit_depth, color_type, interlace = header
    channels = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}[color_type]
    if color_type == 3 and palette is None:
        raise PngError(f"{source}: palette image without PLTE")
    if color_type in (0, 2) and trns:
        expected = 2 if color_type == 0 else 6
        if len(trns) != expected:
            raise PngError(f"{source}: malformed tRNS chunk")
        trns_key = tuple(struct.unpack(">" + "H" * (expected // 2), bytes(trns)))
    else:
        trns_key = None

    try:
        raw = zlib.decompress(b"".join(idat))
    except zlib.error as exc:
        raise PngError(f"{source}: invalid IDAT data ({exc})") from exc

    bits_per_pixel = channels * bit_depth
    row_bytes = (width * bits_per_pixel + 7) // 8
    bpp = max(1, bits_per_pixel // 8)

    if interlace == 0:
        passes = [(0, 0, 1, 1, width, height)]
    elif interlace == 1:
        passes = _adam7_passes(width, height)
    else:
        raise PngError(f"{source}: unknown interlace method {interlace}")

    pixels = array.array("H", bytes(width * height * 8))
    consumed = 0
    for pass_index, (xoff, yoff, xstep, ystep, pw, ph) in enumerate(passes):
        if pw == 0 or ph == 0:
            continue
        pass_row_bytes = (pw * bits_per_pixel + 7) // 8
        needed = ph * (pass_row_bytes + 1)
        chunk = raw[consumed : consumed + needed]
        if len(chunk) != needed:
            raise PngError(
                f"{source}: IDAT too short for pass {pass_index} of {len(passes)}"
            )
        consumed += needed
        rows = _unfilter(chunk, pw, ph, pass_row_bytes, max(1, bits_per_pixel // 8), source)
        for row_index, row in enumerate(rows):
            values = _row_to_rgba(
                row,
                pw,
                color_type,
                bit_depth,
                palette,
                trns,
                trns_key,
            )
            y = yoff + row_index * ystep
            base = (y * width + xoff) * 4
            if xstep == 1:
                pixels[base : base + pw * 4] = values
            else:
                for i in range(pw):
                    dst = base + i * xstep * 4
                    src = i * 4
                    pixels[dst : dst + 4] = values[src : src + 4]

    if consumed > len(raw):
        raise PngError(f"{source}: IDAT has invalid length")
    # Extra decompressed bytes are tolerated (some encoders pad), but a
    # wildly wrong length usually means a corrupt stream.
    if len(raw) - consumed > 8:
        raise PngError(f"{source}: trailing IDAT data")

    out_depth = 16 if bit_depth == 16 else 8
    has_alpha = color_type in (4, 6) or bool(trns) or bool(palette and trns)
    return Image(width, height, out_depth, has_alpha, pixels)


def _parse_ihdr(body, source):
    if len(body) != 13:
        raise PngError(f"{source}: malformed IHDR chunk")
    width, height, bit_depth, color_type, compression, filter_method, interlace = (
        struct.unpack(">IIBBBBB", body)
    )
    if width == 0 or height == 0:
        raise PngError(f"{source}: invalid dimensions {width}x{height}")
    allowed = {
        0: (1, 2, 4, 8, 16),
        2: (8, 16),
        3: (1, 2, 4, 8),
        4: (8, 16),
        6: (8, 16),
    }
    if color_type not in allowed:
        raise PngError(f"{source}: unsupported colour type {color_type}")
    if bit_depth not in allowed[color_type]:
        raise PngError(f"{source}: bit depth {bit_depth} invalid for colour type {color_type}")
    if compression != 0 or filter_method != 0:
        raise PngError(f"{source}: unsupported compression/filter method")
    if interlace not in (0, 1):
        raise PngError(f"{source}: unsupported interlace method {interlace}")
    return width, height, bit_depth, color_type, interlace


def _adam7_passes(width, height):
    # (x offset, y offset, x step, y step), in the order required by the spec.
    layout = (
        (0, 0, 8, 8),
        (4, 0, 8, 8),
        (0, 4, 4, 8),
        (2, 0, 4, 4),
        (0, 2, 2, 4),
        (1, 0, 2, 2),
        (0, 1, 1, 2),
    )
    passes = []
    for xoff, yoff, xstep, ystep in layout:
        if width <= xoff or height <= yoff:
            passes.append((xoff, yoff, xstep, ystep, 0, 0))
            continue
        pw = (width - xoff + xstep - 1) // xstep
        ph = (height - yoff + ystep - 1) // ystep
        passes.append((xoff, yoff, xstep, ystep, pw, ph))
    return passes


def _unfilter(raw, width, height, row_bytes, bpp, source):
    rows = []
    previous = bytearray(row_bytes)
    pos = 0
    for y in range(height):
        filter_type = raw[pos]
        pos += 1
        row = bytearray(raw[pos : pos + row_bytes])
        pos += row_bytes
        if filter_type == 0:
            pass
        elif filter_type == 1:  # Sub
            for i in range(bpp, row_bytes):
                row[i] = (row[i] + row[i - bpp]) & 0xFF
        elif filter_type == 2:  # Up
            for i in range(row_bytes):
                row[i] = (row[i] + previous[i]) & 0xFF
        elif filter_type == 3:  # Average
            for i in range(row_bytes):
                left = row[i - bpp] if i >= bpp else 0
                row[i] = (row[i] + ((left + previous[i]) >> 1)) & 0xFF
        elif filter_type == 4:  # Paeth
            for i in range(row_bytes):
                a = row[i - bpp] if i >= bpp else 0
                b = previous[i]
                c = previous[i - bpp] if i >= bpp else 0
                p = a + b - c
                pa = abs(p - a)
                pb = abs(p - b)
                pc = abs(p - c)
                if pa <= pb and pa <= pc:
                    predictor = a
                elif pb <= pc:
                    predictor = b
                else:
                    predictor = c
                row[i] = (row[i] + predictor) & 0xFF
        else:
            raise PngError(f"{source}: invalid scanline filter {filter_type} at row {y}")
        rows.append(row)
        previous = row
    return rows


def _row_to_rgba(row, width, color_type, bit_depth, palette, trns, trns_key):
    out = array.array("H", bytes(width * 8))
    maxval = 255 if bit_depth == 8 else 65535

    def put(index, r, g, b, a):
        base = index * 4
        out[base] = r
        out[base + 1] = g
        out[base + 2] = b
        out[base + 3] = a

    if color_type == 3:
        for x in range(width):
            if bit_depth == 8:
                idx = row[x]
            else:
                bit = x * bit_depth
                byte = row[bit >> 3]
                shift = 8 - bit_depth - (bit & 7)
                idx = (byte >> shift) & ((1 << bit_depth) - 1)
            if idx * 3 + 2 >= len(palette):
                raise PngError("palette index out of range")
            a = trns[idx] if idx < len(trns) else 255
            put(x, palette[idx * 3], palette[idx * 3 + 1], palette[idx * 3 + 2], a)
        return out

    if color_type == 0:
        for x in range(width):
            if bit_depth == 16:
                v = int.from_bytes(row[x * 2 : x * 2 + 2], "big")
                a = 0 if trns_key and v == trns_key[0] else maxval
            elif bit_depth == 8:
                v = row[x]
                a = 0 if trns_key and v == trns_key[0] else maxval
            else:
                bit = x * bit_depth
                byte = row[bit >> 3]
                shift = 8 - bit_depth - (bit & 7)
                raw_v = (byte >> shift) & ((1 << bit_depth) - 1)
                v = raw_v * 255 // ((1 << bit_depth) - 1)
                key8 = trns_key[0] * 255 // ((1 << bit_depth) - 1) if trns_key else None
                a = 0 if key8 is not None and raw_v == trns_key[0] else maxval
            put(x, v, v, v, a)
        return out

    if color_type == 4:
        if bit_depth == 8:
            for x in range(width):
                v = row[x * 2]
                put(x, v, v, v, row[x * 2 + 1])
        else:
            for x in range(width):
                v = int.from_bytes(row[x * 4 : x * 4 + 2], "big")
                a = int.from_bytes(row[x * 4 + 2 : x * 4 + 4], "big")
                put(x, v, v, v, a)
        return out

    channels = 3 if color_type == 2 else 4
    if bit_depth == 8:
        for x in range(width):
            base = x * channels
            a = row[base + 3] if color_type == 6 else maxval
            if trns_key and color_type == 2:
                if row[base] == trns_key[0] and row[base + 1] == trns_key[1] and row[base + 2] == trns_key[2]:
                    a = 0
            put(x, row[base], row[base + 1], row[base + 2], a)
    else:
        for x in range(width):
            base = x * channels * 2
            r = int.from_bytes(row[base : base + 2], "big")
            g = int.from_bytes(row[base + 2 : base + 4], "big")
            b = int.from_bytes(row[base + 4 : base + 6], "big")
            if color_type == 6:
                a = int.from_bytes(row[base + 6 : base + 8], "big")
            else:
                a = maxval
                if trns_key and (r, g, b) == trns_key:
                    a = 0
            put(x, r, g, b, a)
    return out


# ---------------------------------------------------------------------------
# Writing


def write_png(path, image, compress_level=6):
    """Write ``image`` to ``path`` as a non-interlaced PNG."""
    with open(path, "wb") as handle:
        handle.write(encode_png(image, compress_level))


def encode_png(image, compress_level=6):
    width = image.width
    height = image.height
    channels = 3 if not image.has_alpha else 4
    bit_depth = image.bit_depth
    color_type = 2 if channels == 3 else 6
    pixels = image.pixels

    raw = bytearray()
    for y in range(height):
        raw.append(0)  # filter: none
        start = y * width * 4
        line = array.array("H", pixels[start : start + width * 4])
        if bit_depth == 16 and sys.byteorder == "little":
            line.byteswap()
        if bit_depth == 8:
            # 8-bit samples live in a 16-bit-wide array: narrow to one byte.
            data = array.array("B", line).tobytes()
            sample_bytes = 1
        else:
            data = line.tobytes()
            sample_bytes = 2
        if channels == 3:
            source_stride = 4 * sample_bytes
            target_stride = 3 * sample_bytes
            packed = bytearray(width * target_stride)
            for x in range(width):
                packed[x * target_stride : (x + 1) * target_stride] = data[
                    x * source_stride : x * source_stride + target_stride
                ]
            raw += packed
        else:
            raw += data

    idat = zlib.compress(bytes(raw), compress_level)
    out = bytearray(PNG_SIGNATURE)
    for kind, body in (
        (b"IHDR", struct.pack(">IIBBBBB", width, height, bit_depth, color_type, 0, 0, 0)),
        (b"IDAT", idat),
        (b"IEND", b""),
    ):
        out += struct.pack(">I", len(body))
        out += kind + body
        out += struct.pack(">I", zlib.crc32(kind + body) & 0xFFFFFFFF)
    return bytes(out)


def crop(image, x, y, width, height):
    """Return a new image containing the requested (in-bounds) rectangle."""
    if x < 0 or y < 0 or width <= 0 or height <= 0:
        raise ValueError("crop rectangle must be positive and in bounds")
    if x + width > image.width or y + height > image.height:
        raise ValueError("crop rectangle exceeds image bounds")
    out = array.array("H", bytes(width * height * 8))
    for row in range(height):
        src = ((y + row) * image.width + x) * 4
        dst = row * width * 4
        out[dst : dst + width * 4] = image.pixels[src : src + width * 4]
    return Image(width, height, image.bit_depth, image.has_alpha, out)
