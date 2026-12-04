"""Minimal PNG decoder/encoder.

Only what the icon pipeline needs: 8-bit grayscale / grayscale+alpha /
RGB / RGBA, non-interlaced, no gamma or colour-management side effects.
Pixels are handled as raw encoded values (no linearisation), which is what
alpha coverage needs.
"""

import struct
import zlib

_SIG = b"\x89PNG\r\n\x1a\n"

# (channels, has_alpha) per colour type
_COLOUR_TYPES = {
    0: (1, False),
    2: (3, False),
    3: (1, True),   # palette handled before pixel decoding
    4: (2, True),
    6: (4, True),
}


class PNGError(ValueError):
    pass


class Image:
    """Straight (non-premultiplied) 8-bit sRGB-ish raster."""

    def __init__(self, width, height, pixels, meta=None):
        if len(pixels) != width * height * 4:
            raise ValueError("pixel buffer does not match dimensions")
        self.width = width
        self.height = height
        self.pixels = bytearray(pixels)
        self.meta = dict(meta or {})

    def copy(self):
        return Image(self.width, self.height, self.pixels[:], self.meta)


def _paeth(a, b, c):
    p = a + b - c
    pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
    if pa <= pb and pa <= pc:
        return a
    if pb <= pc:
        return b
    return c


def _unfilter(data, width, height, bpp):
    stride = width * bpp
    out = bytearray(stride * height)
    prev = bytearray(stride)
    pos = 0
    for y in range(height):
        f = data[pos]
        pos += 1
        row = bytearray(data[pos:pos + stride])
        pos += stride
        if len(row) != stride:
            raise PNGError("truncated image data")
        if f == 0:
            pass
        elif f == 1:
            for i in range(bpp, stride):
                row[i] = (row[i] + row[i - bpp]) & 0xFF
        elif f == 2:
            for i in range(stride):
                row[i] = (row[i] + prev[i]) & 0xFF
        elif f == 3:
            for i in range(stride):
                left = row[i - bpp] if i >= bpp else 0
                row[i] = (row[i] + ((left + prev[i]) >> 1)) & 0xFF
        elif f == 4:
            for i in range(stride):
                left = row[i - bpp] if i >= bpp else 0
                upleft = prev[i - bpp] if i >= bpp else 0
                row[i] = (row[i] + _paeth(left, prev[i], upleft)) & 0xFF
        else:
            raise PNGError("unsupported filter type %d" % f)
        out[y * stride:(y + 1) * stride] = row
        prev = row
    return out


def decode_png(path_or_bytes):
    """Decode a PNG file into an :class:`Image` (RGBA8)."""
    if isinstance(path_or_bytes, (bytes, bytearray)):
        blob = bytes(path_or_bytes)
    else:
        with open(path_or_bytes, "rb") as fh:
            blob = fh.read()
    if blob[:8] != _SIG:
        raise PNGError("not a PNG file")
    pos = 8
    ihdr = None
    palette = None
    trns = None
    idat = bytearray()
    while pos < len(blob):
        if pos + 12 > len(blob):
            raise PNGError("truncated chunk header")
        length = struct.unpack(">I", blob[pos:pos + 4])[0]
        ctype = blob[pos + 4:pos + 8]
        body = blob[pos + 8:pos + 8 + length]
        pos += 12 + length
        if len(body) != length:
            raise PNGError("truncated chunk %r" % ctype)
        if ctype == b"IHDR":
            ihdr = struct.unpack(">IIBBBBB", body)
        elif ctype == b"PLTE":
            palette = body
        elif ctype == b"tRNS":
            trns = body
        elif ctype == b"IDAT":
            idat.extend(body)
        elif ctype == b"IEND":
            break
    if ihdr is None:
        raise PNGError("missing IHDR")
    width, height, depth, colour, _comp, filt, interlace = ihdr
    if depth != 8:
        raise PNGError("only 8-bit PNGs are supported (got %d-bit)" % depth)
    if filt != 0:
        raise PNGError("unsupported compression/filter method")
    if interlace != 0:
        raise PNGError("interlaced PNGs are not supported")
    if colour not in _COLOUR_TYPES:
        raise PNGError("unsupported colour type %d" % colour)
    raw = _unfilter(zlib.decompress(bytes(idat)), width, height, _COLOUR_TYPES[colour][0])
    pixels = bytearray(width * height * 4)
    if colour == 0:
        for i, v in enumerate(raw):
            o = i * 4
            pixels[o:o + 4] = bytes((v, v, v, 255))
    elif colour == 4:
        for i in range(width * height):
            v, a = raw[2 * i], raw[2 * i + 1]
            o = i * 4
            pixels[o:o + 4] = bytes((v, v, v, a))
    elif colour == 2:
        for i in range(width * height):
            o = i * 4
            pixels[o:o + 3] = raw[3 * i:3 * i + 3]
            pixels[o + 3] = 255
    elif colour == 3:
        if palette is None:
            raise PNGError("palette image without PLTE")
        alpha_entries = trns or b""
        for i in range(width * height):
            idx = raw[i]
            if idx * 3 + 2 >= len(palette):
                raise PNGError("palette index out of range")
            o = i * 4
            pixels[o:o + 3] = palette[idx * 3:idx * 3 + 3]
            pixels[o + 3] = alpha_entries[idx] if idx < len(alpha_entries) else 255
    else:  # colour == 6
        pixels[:] = raw
    return Image(width, height, pixels, {"colour_type": colour})


def _chunk(ctype, body):
    return (struct.pack(">I", len(body)) + ctype + body
            + struct.pack(">I", zlib.crc32(ctype + body) & 0xFFFFFFFF))


def _filter_rows(rows, bpp):
    """Apply the adaptive 0..4 row filters; ``rows`` is an iterable of bytes."""
    raw = bytearray()
    prev = bytearray(len(rows[0]) if rows else 0)
    stride = len(prev)
    for row in rows:
        best = None
        for f in range(5):
            filtered = bytearray(stride)
            for i in range(stride):
                a = row[i - bpp] if i >= bpp else 0
                b = prev[i]
                c = prev[i - bpp] if i >= bpp else 0
                if f == 0:
                    pred = 0
                elif f == 1:
                    pred = a
                elif f == 2:
                    pred = b
                elif f == 3:
                    pred = (a + b) >> 1
                else:
                    pred = _paeth(a, b, c)
                filtered[i] = (row[i] - pred) & 0xFF
            score = sum(v if v < 128 else 256 - v for v in filtered)
            if best is None or score < best[0]:
                best = (score, f, filtered)
        raw.append(best[1])
        raw.extend(best[2])
        prev = row
    return raw


def _compress_png(width, height, bit_depth, colour_type, rows, bpp):
    ihdr = struct.pack(">IIBBBBB", width, height, bit_depth, colour_type, 0, 0, 0)
    raw = _filter_rows(rows, bpp)
    return (_SIG + _chunk(b"IHDR", ihdr)
            + _chunk(b"IDAT", zlib.compress(bytes(raw), 9)) + _chunk(b"IEND", b""))


def encode_png(image):
    """Encode an :class:`Image` as RGBA8 PNG bytes (adaptive per-row filter)."""
    width, height = image.width, image.height
    stride = width * 4
    rows = [image.pixels[y * stride:(y + 1) * stride] for y in range(height)]
    return _compress_png(width, height, 8, 6, rows, 4)


def encode_gray_png(width, height, values):
    """Encode one byte per pixel as an 8-bit grayscale PNG."""
    if len(values) != width * height:
        raise ValueError("grayscale buffer does not match dimensions")
    rows = [bytes(values[y * width:(y + 1) * width]) for y in range(height)]
    return _compress_png(width, height, 8, 0, rows, 1)


def save_gray_png(path, width, height, values):
    with open(path, "wb") as fh:
        fh.write(encode_gray_png(width, height, values))


def save_png(image, path):
    with open(path, "wb") as fh:
        fh.write(encode_png(image))
