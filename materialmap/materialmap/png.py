"""Minimal dependency-free PNG codec (8-bit and 16-bit, non-interlaced).

Only what the material-map tool needs:

* decode RGB (color type 2) and RGBA (color type 6), bit depth 8/16
* encode RGB/RGBA at 8 bits, plus 8-bit grayscale and indexed/palette images
  (the latter two are used for the numeric id map and the pending mask)

Everything else (interlacing, palette-with-tRNS decoding, other color types)
fails with an explicit error rather than silently producing wrong pixels.
"""

from __future__ import annotations

import struct
import zlib

PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"

# color type -> (allowed bit depths, channels)
_COLOR_TYPES = {
    0: ((8, 16), 1),   # grayscale
    2: ((8, 16), 3),   # RGB
    3: ((1, 2, 4, 8), 1),  # indexed
    4: ((8, 16), 2),   # grayscale + alpha
    6: ((8, 16), 4),   # RGBA
}


class PngError(Exception):
    """Raised when a PNG cannot be decoded by this small codec."""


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


def _unfilter(raw: bytes, width: int, height: int, channels: int, bit_depth: int) -> bytearray:
    bpp = max(1, channels * bit_depth // 8)
    stride = width * channels * bit_depth // 8
    out = bytearray(stride * height)
    pos = 0
    prev = bytearray(stride)
    for row in range(height):
        filter_type = raw[pos]
        pos += 1
        line = bytearray(raw[pos:pos + stride])
        pos += stride
        if filter_type == 0:
            pass
        elif filter_type == 1:  # Sub
            for i in range(bpp, stride):
                line[i] = (line[i] + line[i - bpp]) & 0xFF
        elif filter_type == 2:  # Up
            for i in range(stride):
                line[i] = (line[i] + prev[i]) & 0xFF
        elif filter_type == 3:  # Average
            for i in range(stride):
                left = line[i - bpp] if i >= bpp else 0
                line[i] = (line[i] + ((left + prev[i]) // 2)) & 0xFF
        elif filter_type == 4:  # Paeth
            for i in range(stride):
                left = line[i - bpp] if i >= bpp else 0
                up_left = prev[i - bpp] if i >= bpp else 0
                line[i] = (line[i] + _paeth(left, prev[i], up_left)) & 0xFF
        else:
            raise PngError(f"unsupported PNG filter type {filter_type} on row {row}")
        out[row * stride:(row + 1) * stride] = line
        prev = line
    return out


def _unpack_packed_indices(flat: bytearray, width: int, height: int, bit_depth: int) -> bytearray:
    """Expand sub-byte packed palette indices (bit depths 1/2/4) to one byte."""
    if bit_depth == 8:
        return bytearray(flat[: width * height])
    per_byte = 8 // bit_depth
    mask = (1 << bit_depth) - 1
    out = bytearray(width * height)
    stride = (width * bit_depth + 7) // 8
    for y in range(height):
        row = flat[y * stride:(y + 1) * stride]
        for x in range(width):
            byte = row[x // per_byte]
            shift = 8 - bit_depth * (x % per_byte + 1)
            out[y * width + x] = (byte >> shift) & mask
    return out


def _chunk(tag: bytes, data: bytes) -> bytes:
    return (
        struct.pack(">I", len(data))
        + tag
        + data
        + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)
    )


def read_png(path: str) -> tuple[bytearray, int, int, dict]:
    """Read a PNG file.

    Returns ``(pixels, width, height, info)`` where ``pixels`` is a flat
    ``bytearray`` normalized to RGBA8 (length ``width*height*4``) and
    ``info`` describes the source format (``color_type``, ``bit_depth``,
    ``had_alpha``).
    """

    with open(path, "rb") as handle:
        data = handle.read()
    if not data.startswith(PNG_SIGNATURE):
        raise PngError(f"{path}: not a PNG file (bad signature)")
    pos = len(PNG_SIGNATURE)
    width = height = bit_depth = color_type = None
    interlaced = False
    idat = bytearray()
    plte: bytes | None = None
    trns: bytes | None = None
    while pos < len(data):
        (length,) = struct.unpack(">I", data[pos:pos + 4])
        tag = data[pos + 4:pos + 8]
        body = data[pos + 8:pos + 8 + length]
        crc_stored = struct.unpack(">I", data[pos + 8 + length:pos + 12 + length])[0]
        if zlib.crc32(tag + body) & 0xFFFFFFFF != crc_stored:
            raise PngError(f"{path}: CRC mismatch in {tag.decode('ascii', 'replace')} chunk")
        pos += 12 + length
        if tag == b"IHDR":
            width, height, bit_depth, color_type, compression, flt, interlace = struct.unpack(
                ">IIBBBBB", body
            )
            if compression != 0 or flt != 0:
                raise PngError(f"{path}: unsupported compression/filter method")
            if interlace:
                raise PngError(f"{path}: Adam7 interlaced PNGs are not supported")
            if color_type not in _COLOR_TYPES:
                raise PngError(f"{path}: unsupported PNG color type {color_type}")
            allowed, _ = _COLOR_TYPES[color_type]
            if bit_depth not in allowed:
                raise PngError(
                    f"{path}: bit depth {bit_depth} not allowed for color type {color_type}"
                )
        elif tag == b"IDAT":
            idat.extend(body)
        elif tag == b"PLTE":
            plte = body
        elif tag == b"tRNS":
            trns = body
        elif tag == b"IEND":
            break
    if width is None:
        raise PngError(f"{path}: missing IHDR chunk")

    # Indexed/palette input (color type 3): unpack indices through PLTE and
    # optional tRNS so the id-map we write can also be read back normally.
    if color_type == 3:
        if plte is None:
            raise PngError(f"{path}: indexed PNG is missing its PLTE chunk")
        raw = zlib.decompress(bytes(idat))
        indices_flat = _unfilter(raw, width, height, 1, bit_depth)
        indices = _unpack_packed_indices(indices_flat, width, height, bit_depth)
        rgba = bytearray(width * height * 4)
        for i, index in enumerate(indices):
            entry = index * 3
            if entry + 2 >= len(plte):
                raise PngError(f"{path}: palette index {index} out of range")
            d = i * 4
            rgba[d] = plte[entry]
            rgba[d + 1] = plte[entry + 1]
            rgba[d + 2] = plte[entry + 2]
            rgba[d + 3] = trns[index] if trns and index < len(trns) else 255
        info = {"color_type": color_type, "bit_depth": bit_depth, "had_alpha": bool(trns)}
        return rgba, width, height, info

    channels = _COLOR_TYPES[color_type][1]
    raw = zlib.decompress(bytes(idat))
    flat = _unfilter(raw, width, height, channels, bit_depth)

    # Normalize 16-bit samples to 8-bit by taking the high byte.
    if bit_depth == 16:
        flat = bytearray(flat[0::2])
        channels8 = channels
    else:
        channels8 = channels

    rgba = bytearray(width * height * 4)
    had_alpha = color_type in (4, 6)
    n = width * height
    if color_type in (2, 6):
        for i in range(n):
            s = i * channels8
            d = i * 4
            rgba[d] = flat[s]
            rgba[d + 1] = flat[s + 1]
            rgba[d + 2] = flat[s + 2]
            rgba[d + 3] = flat[s + 3] if had_alpha else 255
    else:  # grayscale (0) or grayscale+alpha (4)
        for i in range(n):
            s = i * channels8
            d = i * 4
            gray = flat[s]
            rgba[d] = rgba[d + 1] = rgba[d + 2] = gray
            rgba[d + 3] = flat[s + 1] if had_alpha else 255

    info = {"color_type": color_type, "bit_depth": bit_depth, "had_alpha": had_alpha}
    return rgba, width, height, info


def _encode(width: int, height: int, channels: int, pixels: bytes | bytearray) -> bytes:
    color_type = {1: 0, 3: 2, 4: 6}[channels]
    stride = width * channels
    raw = bytearray()
    for row in range(height):
        raw.append(0)  # filter type 0 (None) — simple and robust for flat art
        raw.extend(pixels[row * stride:(row + 1) * stride])
    ihdr = struct.pack(">IIBBBBB", width, height, 8, color_type, 0, 0, 0)
    return (
        PNG_SIGNATURE
        + _chunk(b"IHDR", ihdr)
        + _chunk(b"IDAT", zlib.compress(bytes(raw), 9))
        + _chunk(b"IEND", b"")
    )


def write_rgb(path: str, pixels: bytes | bytearray, width: int, height: int) -> None:
    """Write an 8-bit RGB PNG (3 channels, no interpolation/rescaling)."""
    if len(pixels) != width * height * 3:
        raise ValueError("RGB pixel buffer size does not match width/height")
    with open(path, "wb") as handle:
        handle.write(_encode(width, height, 3, pixels))


def write_rgba(path: str, pixels: bytes | bytearray, width: int, height: int) -> None:
    """Write an 8-bit RGBA PNG (4 channels)."""
    if len(pixels) != width * height * 4:
        raise ValueError("RGBA pixel buffer size does not match width/height")
    with open(path, "wb") as handle:
        handle.write(_encode(width, height, 4, pixels))


def write_gray(path: str, values: bytes | bytearray, width: int, height: int) -> None:
    """Write an 8-bit grayscale PNG — used for numeric ids and the mask."""
    if len(values) != width * height:
        raise ValueError("grayscale buffer size does not match width/height")
    with open(path, "wb") as handle:
        handle.write(_encode(width, height, 1, values))


def write_indexed(
    path: str,
    indices: bytes | bytearray,
    width: int,
    height: int,
    palette: list[tuple[int, int, int]],
    transparent_index: int | None = None,
) -> None:
    """Write an 8-bit indexed PNG.

    The numeric id map uses this when ids fit the palette: index == material
    id, palette entries are the material colors, so the file doubles as a
    directly inspectable color image while staying a plain lookup table.
    """
    if len(indices) != width * height:
        raise ValueError("index buffer size does not match width/height")
    if not palette or len(palette) > 256:
        raise ValueError("indexed PNG palette must contain 1..256 entries")
    plte = bytearray()
    for entry in palette:
        plte.extend(entry)
    chunks = [
        _chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 3, 0, 0, 0)),
        _chunk(b"PLTE", bytes(plte)),
    ]
    if transparent_index is not None:
        # tRNS for indexed PNG: one alpha byte per entry, first 0 marks bg.
        trns = bytearray(b"\xff" * len(palette))
        trns[transparent_index] = 0
        chunks.append(_chunk(b"tRNS", bytes(trns)))
    raw = bytearray()
    for row in range(height):
        raw.append(0)
        raw.extend(indices[row * width:(row + 1) * width])
    chunks.append(_chunk(b"IDAT", zlib.compress(bytes(raw), 9)))
    chunks.append(_chunk(b"IEND", b""))
    with open(path, "wb") as handle:
        handle.write(PNG_SIGNATURE + b"".join(chunks))
