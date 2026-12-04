"""PNG codec tests: round-trip, filter coverage, alpha handling."""

import unittest

from sdfkit.pngcodec import (PNGError, decode_png, encode_png, encode_gray_png,
                             Image)


class PNGCodecTests(unittest.TestCase):
    def test_rgba_round_trip_preserves_pixels(self):
        w, h = 7, 5
        pixels = bytearray()
        for i in range(w * h):
            pixels.extend((i * 5 % 256, (i * 3 + 7) % 256, (255 - i) % 256, i % 256))
        src = Image(w, h, pixels)
        blob = encode_png(src)
        decoded = decode_png(blob)
        self.assertEqual((decoded.width, decoded.height), (w, h))
        self.assertEqual(bytes(decoded.pixels), bytes(pixels))

    def test_all_filter_types_round_trip(self):
        # An image with sharp gradients exercises each adaptive row filter.
        w, h = 16, 9
        pixels = bytearray()
        for y in range(h):
            for x in range(w):
                pixels.extend(((x * 17 + y * 3) % 256, (x * 7) % 256,
                               (y * 29) % 256, (255 if (x + y) % 2 else 0)))
        src = Image(w, h, pixels)
        blob = encode_png(src)
        self.assertEqual(bytes(decode_png(blob).pixels), bytes(pixels))

    def test_transparent_pixels_keep_alpha(self):
        w, h = 4, 4
        pixels = bytearray(w * h * 4)
        for i in range(w * h):
            pixels[i * 4:i * 4 + 4] = bytes((255, 255, 255, 0))
        src = Image(w, h, pixels)
        decoded = decode_png(encode_png(src))
        self.assertEqual([decoded.pixels[i * 4 + 3] for i in range(w * h)], [0] * 16)

    def test_gray_png_round_trip(self):
        values = [0, 63, 127, 128, 200, 255]
        blob = encode_gray_png(2, 3, values)
        img = decode_png(blob)
        self.assertEqual((img.width, img.height), (2, 3))
        self.assertEqual([img.pixels[i * 4] for i in range(6)], values)

    def test_corrupt_signature_is_rejected(self):
        with self.assertRaises(PNGError):
            decode_png(b"not a png at all")


if __name__ == "__main__":
    unittest.main()
