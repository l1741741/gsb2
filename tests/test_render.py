import struct
import tempfile
import unittest
import zlib
from pathlib import Path

from aspect_audit.imaging import compose_pair_screenshot, write_png


def read_png_info(path: Path):
    data = path.read_bytes()
    assert data[:8] == b"\x89PNG\r\n\x1a\n"
    pos = 8
    width = height = None
    idat = b""
    while pos < len(data):
        length = struct.unpack(">I", data[pos:pos + 4])[0]
        kind = data[pos + 4:pos + 8]
        body = data[pos + 8:pos + 8 + length]
        if kind == b"IHDR":
            width, height, bit, ctype = struct.unpack(">IIBB", body[:10])
        elif kind == b"IDAT":
            idat += body
        pos += 12 + length
    raw = zlib.decompress(idat)
    return width, height, raw


class TestPngAndCompose(unittest.TestCase):
    def test_write_png_roundtrip_structure(self):
        w, h = 12, 8
        rgb = bytearray()
        for y in range(h):
            for x in range(w):
                rgb += bytes((x * 20 % 256, y * 30 % 256, 128))
        with tempfile.TemporaryDirectory() as td:
            out = Path(td) / "x.png"
            write_png(out, w, h, rgb)
            pw, ph, raw = read_png_info(out)
            self.assertEqual((pw, ph), (w, h))
            self.assertEqual(len(raw), h * (1 + w * 3))
            self.assertTrue(out.stat().st_size > 100)

    def test_compose_pair_screenshot_dimensions(self):
        w, h = 40, 30
        frame = bytearray(w * h * 3)
        for i in range(0, len(frame), 3):
            frame[i], frame[i + 1], frame[i + 2] = (120, 60, 20)
        panels = [
            {"rgb": frame, "w": w, "h": h, "rect": (0, 0.1, 1, 0.9),
             "ghost": (0, 0, 1, 1), "color": (0, 230, 118),
             "title": "MASTER W1 S1", "subtitle": "T=1.00 A=2.35"},
            {"rgb": bytearray(frame), "w": w, "h": h, "rect": (0, 0, 1, 1),
             "ghost": (0, 0.1, 1, 0.9), "color": (255, 82, 82),
             "title": "DELIVER W1 S1", "subtitle": "T=1.00 A=1.78"},
        ]
        with tempfile.TemporaryDirectory() as td:
            out = Path(td) / "shot.png"
            compose_pair_screenshot(panels, out, footer="LEGEND")
            pw, ph, _ = read_png_info(out)
            # margin 18*2 + 2*40 + gap 26 = 142 wide
            self.assertEqual(pw, 142)
            # margin 18 + header 48 + 30 + footer 28 + margin 18 = 142 tall
            self.assertEqual(ph, 142)
            self.assertTrue(out.stat().st_size > 500)


if __name__ == "__main__":
    unittest.main()
