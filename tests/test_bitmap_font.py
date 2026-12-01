"""字库完整性与 OCR 模板自洽测试。"""

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from contact_sheet import bitmapfont as font  # noqa: E402
from contact_sheet.gfx import Canvas  # noqa: E402


class FontTests(unittest.TestCase):
    def test_all_glyphs_well_formed(self):
        for ch, rows in font.GLYPHS.items():
            self.assertEqual(len(rows), font.GLYPH_H, f"{ch!r} 行数不对")
            for r in rows:
                self.assertEqual(len(r), font.GLYPH_W, f"{ch!r} 行宽不对: {r!r}")
                self.assertTrue(set(r) <= {"#", "."}, f"{ch!r} 含非法像素 {r!r}")

    def test_label_charset_covered(self):
        # 接触表与测试片实际用到的全部字符都必须有字模 (未知字符会变 ?)
        charset = ("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ "
                   "#:.-_/(),+=!?'*<>%&$@[]\\|{}^`~;\"")
        for ch in charset:
            self.assertIn(ch, font.GLYPHS, f"缺字模: {ch!r}")
        # 未知字符归一为 ? 字模 (绘制时不会抛异常)
        self.assertEqual(font.normalize_char("中文"), "?")

    def test_draw_then_recognize_digits_roundtrip(self):
        for scale in (1, 2, 3, 5):
            c = Canvas(400, 80, background=(10, 10, 16))
            text = "0123456789"
            x, y = 10, 10
            c.draw_text(text, x, y, scale=scale, color=(255, 255, 255))
            lum = []
            from contact_sheet.pngcodec import luma
            lum_full = luma(c.rgb_bytes(), c.w, c.h)
            gw, gh = font.GLYPH_W * scale, font.GLYPH_H * scale
            pitch = font.ADVANCE * scale
            for k, ch in enumerate(text):
                crop = []
                gx = x + k * pitch
                for yy in range(y, y + gh):
                    for xx in range(gx, gx + gw):
                        crop.append(lum_full[yy * c.w + xx])
                got, score, _ = font.match_digit(crop, gw, gh, scale)
                self.assertEqual(got, ch, f"scale={scale} 数字 {ch} 误识为 {got} score={score}")
                self.assertLess(score, 0.05)


if __name__ == "__main__":
    unittest.main()
