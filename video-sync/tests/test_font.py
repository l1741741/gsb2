import unittest

from vsync.font import Canvas, read_text, text_size


class TestFont(unittest.TestCase):
    def test_size(self):
        w, h = text_size("AB", 2)
        self.assertEqual(h, 14)
        self.assertEqual(w, 2 * 12 - 2)  # pitch 6*scale=12, last trailing gap removed

    def test_render_read_roundtrip(self):
        for text, scale in [("000123", 7), ("A1", 5), ("NO COVERAGE", 4),
                            ("2026-12-01 00:00:00:00", 2), ("PREV A1  NEXT A3", 2)]:
            w, h = text_size(text, scale)
            canvas = Canvas(w + 8, h + 8)
            canvas.draw_text(4, 4, text, scale=scale, color=(255, 255, 255))
            got = read_text(canvas.rgb(), canvas.w, canvas.h, 4, 4, scale,
                            max_chars=len(text) + 2, threshold=110)
            norm = lambda s: "".join(ch for ch in s.upper() if ch.isalnum() or ch in ":-")
            self.assertEqual(norm(got), norm(text), f"{text!r} -> {got!r}")

    def test_unknown_char_is_question(self):
        c = Canvas(40, 20)
        c.draw_text(0, 0, "中", scale=2)
        # Should not raise and produce something.
        self.assertEqual(len(c.rgb()), 40 * 20 * 3)


if __name__ == "__main__":
    unittest.main()
