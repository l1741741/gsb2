import os
import struct
import sys
import tempfile
import unittest
import zlib

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from lutproof.pngcodec import (  # noqa: E402
    PNGError,
    decode_png,
    encode_png,
    read_png,
    write_png,
    _chunk,
)


def _paeth(a, b, c):
    p = a + b - c
    pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
    if pa <= pb and pa <= pc:
        return a
    if pb <= pc:
        return b
    return c


def _build_filtered_png(width, height, bit_depth, color_type, pixels, filters):
    """手工构造带指定逐行过滤类型的 PNG（用于验证解码器对非 None 滤波的支持）。"""
    channels = {2: 3, 6: 4}[color_type]
    bps = bit_depth // 8
    bpp = channels * bps
    stride = width * bpp
    if bit_depth == 8:
        raw_rows = [bytes(pixels[y * stride:(y + 1) * stride]) for y in range(height)]
    else:
        raw_rows = []
        for y in range(height):
            row = bytearray(stride)
            for x in range(width):
                for c in range(channels):
                    v = pixels[(y * width + x) * channels + c]
                    off = (x * channels + c) * 2
                    row[off] = (v >> 8) & 0xFF
                    row[off + 1] = v & 0xFF
            raw_rows.append(bytes(row))

    raw = bytearray()
    prev = bytes(stride)
    for y, ftype in enumerate(filters):
        row = raw_rows[y]
        filtered = bytearray(stride)
        for i in range(stride):
            left = row[i - bpp] if i >= bpp else 0
            up = prev[i]
            ul = prev[i - bpp] if i >= bpp else 0
            if ftype == 0:
                filtered[i] = row[i]
            elif ftype == 1:
                filtered[i] = (row[i] - left) & 0xFF
            elif ftype == 2:
                filtered[i] = (row[i] - up) & 0xFF
            elif ftype == 3:
                filtered[i] = (row[i] - (left + up) // 2) & 0xFF
            else:
                filtered[i] = (row[i] - _paeth(left, up, ul)) & 0xFF
        raw.append(ftype)
        raw.extend(filtered)
        prev = row

    ihdr = struct.pack(">IIBBBBB", width, height, bit_depth, color_type, 0, 0, 0)
    return (b"\x89PNG\r\n\x1a\n" + _chunk(b"IHDR", ihdr)
            + _chunk(b"IDAT", zlib.compress(bytes(raw), 9)) + _chunk(b"IEND", b""))


class TestPngCodec(unittest.TestCase):
    def test_roundtrip_all_supported(self):
        for depth, ctype in ((8, 2), (16, 2), (8, 6), (16, 6)):
            with self.subTest(depth=depth, ctype=ctype):
                ch = 3 if ctype == 2 else 4
                w, h = 7, 4
                maxc = 255 if depth == 8 else 65535
                pix = [(i * 131 + 7) % (maxc + 1) for i in range(w * h * ch)]
                blob = encode_png(w, h, depth, ctype, pix)
                img = decode_png(blob)
                self.assertEqual(img.pixels, pix)
                self.assertEqual((img.width, img.height), (w, h))
                self.assertEqual(img.bit_depth, depth)
                self.assertEqual(img.color_type, ctype)

    def test_read_write_file_and_pixel_access(self):
        with tempfile.TemporaryDirectory() as td:
            p = os.path.join(td, "x.png")
            pix = [10, 20, 30, 255, 40, 50, 60, 128]
            write_png(p, 2, 1, 8, 6, pix)
            img = read_png(p)
            self.assertEqual(img.pixel(0, 0), (10, 20, 30, 255))
            self.assertEqual(img.pixel(1, 0), (40, 50, 60, 128))
            with self.assertRaises(IndexError):
                img.pixel(2, 0)

    def test_all_filters_decoded_8bit_rgba(self):
        w, h = 6, 5
        pix = [(x * 37 + y * 91 + c * 13) & 0xFF
               for y in range(h) for x in range(w) for c in range(4)]
        blob = _build_filtered_png(w, h, 8, 6, pix, [0, 1, 2, 3, 4])
        img = decode_png(blob)
        self.assertEqual(img.pixels, pix)

    def test_paeth_filter_16bit_rgb(self):
        w, h = 5, 3
        pix = [(x * 9001 + y * 1234 + c * 777) % 65536
               for y in range(h) for x in range(w) for c in range(3)]
        blob = _build_filtered_png(w, h, 16, 2, pix, [4, 1, 3])
        img = decode_png(blob)
        self.assertEqual(img.pixels, pix)

    def test_reject_unsupported(self):
        with self.assertRaises(PNGError):
            decode_png(b"not a png at all" + b"\0" * 40)
        # 调色板颜色类型 3
        ihdr = struct.pack(">IIBBBBB", 2, 2, 8, 3, 0, 0, 0)
        blob = b"\x89PNG\r\n\x1a\n" + _chunk(b"IHDR", ihdr) + _chunk(b"IEND", b"")
        with self.assertRaises(PNGError):
            decode_png(blob)


if __name__ == "__main__":
    unittest.main()
