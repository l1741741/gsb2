import struct
import unittest
import zlib

from mural_composite.pngio import (
    PNGError, PNG_SIGNATURE, read_gray, read_rgb, write_gray, write_rgb,
)

import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
from fixtures import solid, write_inputs  # noqa: E402


def _chunk(kind: bytes, payload: bytes) -> bytes:
    crc = zlib.crc32(kind + payload) & 0xFFFFFFFF
    return struct.pack(">I", len(payload)) + kind + payload + struct.pack(">I", crc)


class PNGRoundTripTests(unittest.TestCase):
    def test_rgb_round_trip_preserves_every_byte(self):
        image = solid(4, 3, (10, 20, 30))
        path = self._tmp("rgb.png")
        write_rgb(path, image)
        loaded = read_rgb(path)
        self.assertEqual((loaded.width, loaded.height), (4, 3))
        self.assertEqual(loaded.data, image.data)

    def test_gray_round_trip_preserves_every_byte(self):
        data = bytes([0, 1, 2, 3, 4, 5])
        from mural_composite.pngio import GrayImage
        image = GrayImage(3, 2, data)
        path = self._tmp("gray.png")
        write_gray(path, image)
        loaded = read_gray(path)
        self.assertEqual(loaded.data, data)

    def test_reader_handles_sub_and_paeth_filters(self):
        # Encode the same 2x2 image three times with different filter types
        # and confirm our decoder reproduces the source rows.
        pixels = bytes([10, 50, 200, 7, 90, 255, 4, 8, 12, 16, 20, 24])
        rows = [pixels[0:6], pixels[6:12]]
        for filter_type in (1, 4):
            data = bytearray()
            previous = bytes([0, 0, 0, 0, 0, 0])
            bpp = 3
            for row in rows:
                encoded = bytearray(6)
                for i in range(6):
                    left = row[i - bpp] if i >= bpp else 0
                    up = previous[i]
                    up_left = previous[i - bpp] if i >= bpp else 0
                    if filter_type == 1:
                        predictor = left
                    else:
                        predictor = _paeth(left, up, up_left)
                    encoded[i] = (row[i] - predictor) & 0xFF
                data.extend(bytes([filter_type]) + encoded)
                previous = row
            payload = (
                PNG_SIGNATURE
                + _chunk(b"IHDR", struct.pack(">IIBBBBB", 2, 2, 8, 2, 0, 0, 0))
                + _chunk(b"IDAT", zlib.compress(bytes(data)))
                + _chunk(b"IEND", b"")
            )
            path = self._tmp(f"filter{filter_type}.png")
            path.write_bytes(payload)
            self.assertEqual(read_rgb(path).data, pixels)

    def test_bad_crc_is_rejected(self):
        directory = self._tmp("crc").parent
        base, _patch, _mask = write_inputs(
            directory, solid(3, 2, (1, 2, 3)), solid(2, 2, (9, 9, 9)),
            __import__("mural_composite.pngio", fromlist=["GrayImage"]).GrayImage(
                2, 2, bytes(4)))
        blob = bytearray(base.read_bytes())
        blob[20] ^= 0xFF  # corrupt IHDR payload
        broken = self._tmp("broken.png")
        broken.write_bytes(bytes(blob))
        with self.assertRaises(PNGError):
            read_rgb(broken)

    def test_grayscale_rejected_as_base_and_rgb_rejected_as_mask(self):
        from mural_composite.pngio import GrayImage
        gray = self._tmp("gray_as_base.png")
        write_gray(gray, GrayImage(4, 4, bytes(16)))
        with self.assertRaises(PNGError):
            read_rgb(gray)
        rgb = self._tmp("rgb_as_mask.png")
        write_rgb(rgb, solid(4, 4, (5, 5, 5)))
        with self.assertRaises(PNGError):
            read_gray(rgb)

    def test_rgba_is_rejected_with_an_actionable_message(self):
        path = self._tmp("rgba.png")
        # 2x2 RGBA rows: each row is filter byte + 8 bytes.
        scanlines = b"".join(bytes([0]) + bytes(8) for _ in range(2))
        payload = (
            PNG_SIGNATURE
            + _chunk(b"IHDR", struct.pack(">IIBBBBB", 2, 2, 8, 6, 0, 0, 0))
            + _chunk(b"IDAT", zlib.compress(scanlines))
            + _chunk(b"IEND", b"")
        )
        path.write_bytes(payload)
        with self.assertRaisesRegex(PNGError, "RGBA"):
            read_rgb(path)

    def _tmp(self, name: str) -> Path:
        directory = self.__class__._directory
        return directory / name

    @classmethod
    def setUpClass(cls):
        import tempfile
        cls._directory = Path(tempfile.mkdtemp(prefix="mural-png-"))


def _paeth(a: int, b: int, c: int) -> int:
    p = a + b - c
    pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
    if pa <= pb and pa <= pc:
        return a
    if pb <= pc:
        return b
    return c


if __name__ == "__main__":
    unittest.main()
