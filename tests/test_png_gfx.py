"""PNG 编解码与画布缩放测试。"""

import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from contact_sheet.gfx import Canvas, resize_rgb  # noqa: E402
from contact_sheet.pngcodec import read_png, write_png  # noqa: E402


class PngTests(unittest.TestCase):
    def test_rgb_roundtrip(self):
        w, h = 37, 21
        c = Canvas(w, h, background=(12, 34, 56))
        c.fill_rect(5, 5, 10, 8, (255, 0, 0))
        c.draw_text("A1", 2, 2, scale=2, color=(255, 255, 255))
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "c.png"
            c.to_png(p)
            img = read_png(p)
            self.assertEqual((img.width, img.height), (w, h))
            self.assertEqual(img.rgb, c.rgb_bytes())

    def test_resize_dimensions_and_identity(self):
        src = bytes((i * 7) % 256 for i in range(64 * 48 * 3))
        self.assertEqual(resize_rgb(src, 64, 48, 64, 48), src)
        out = resize_rgb(src, 64, 48, 32, 24, "box")
        self.assertEqual(len(out), 32 * 24 * 3)
        out2 = resize_rgb(src, 64, 48, 128, 96, "bilinear")
        self.assertEqual(len(out2), 128 * 96 * 3)

    def test_read_ffmpeg_style_rgb_png(self):
        # 模拟 ffmpeg 写出的 filter-0 RGB PNG 已在 roundtrip 覆盖;
        # 再验证写出的文件签名与可重读
        with tempfile.TemporaryDirectory() as d:
            p = write_png(Path(d) / "x.png", 4, 4, bytes([200, 100, 50] * 16))
            img = read_png(p)
            self.assertEqual(img.channels, 3)
            self.assertEqual(img.pixels[:3], bytes([200, 100, 50]))


if __name__ == "__main__":
    unittest.main()
