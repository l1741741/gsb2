"""Tests for the zero-dependency PNG codec."""

import os
import tempfile
import unittest

from materialmap.png import (
    PngError,
    read_png,
    write_gray,
    write_indexed,
    write_rgb,
    write_rgba,
)


class PngCodecTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.mkdtemp(prefix="mmtest_")

    def _path(self, name: str) -> str:
        return os.path.join(self.tmp, name)

    def test_rgb_roundtrip(self) -> None:
        width, height = 5, 3
        pixels = bytearray()
        for y in range(height):
            for x in range(width):
                pixels.extend((x * 40, y * 80, (x + y) * 25))
        path = self._path("rgb.png")
        write_rgb(path, pixels, width, height)
        decoded, w, h, info = read_png(path)
        self.assertEqual((w, h), (width, height))
        self.assertFalse(info["had_alpha"])
        for i in range(width * height):
            self.assertEqual(tuple(decoded[i * 4:i * 4 + 3]), tuple(pixels[i * 3:i * 3 + 3]))
            self.assertEqual(decoded[i * 4 + 3], 255)

    def test_rgba_roundtrip_preserves_transparency(self) -> None:
        pixels = bytearray()
        for i in range(4):
            pixels.extend((10 * i, 20 * i, 30 * i, 0 if i == 2 else 255))
        path = self._path("rgba.png")
        write_rgba(path, pixels, 2, 2)
        decoded, w, h, info = read_png(path)
        self.assertTrue(info["had_alpha"])
        self.assertEqual(decoded[2 * 4 + 3], 0)
        self.assertEqual(decoded[0 * 4 + 3], 255)

    def test_gray_roundtrip(self) -> None:
        values = bytearray([0, 64, 128, 255, 33, 77])
        path = self._path("gray.png")
        write_gray(path, values, 3, 2)
        decoded, w, h, _ = read_png(path)
        self.assertEqual([decoded[i * 4] for i in range(6)], list(values))

    def test_indexed_roundtrip_with_transparent_entry(self) -> None:
        indices = bytearray([0, 1, 2, 1])
        palette = [(10, 20, 30), (200, 100, 50), (0, 255, 0)]
        path = self._path("idx.png")
        write_indexed(path, indices, 2, 2, palette, transparent_index=0)
        decoded, w, h, info = read_png(path)
        self.assertEqual(info["color_type"], 3)
        # Entry 0 carries tRNS alpha 0; the rest are opaque.
        self.assertEqual(decoded[3], 0)
        self.assertEqual(decoded[7], 255)
        self.assertEqual(tuple(decoded[4:7]), palette[1])

    def test_rejects_non_png(self) -> None:
        path = self._path("bogus.png")
        with open(path, "wb") as handle:
            handle.write(b"not a png at all")
        with self.assertRaises(PngError):
            read_png(path)

    def test_size_mismatch_raises(self) -> None:
        with self.assertRaises(ValueError):
            write_rgb(self._path("bad.png"), bytearray(3), 2, 2)


if __name__ == "__main__":
    unittest.main()
