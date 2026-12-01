import unittest

from aspect_audit.media import (DisplayTransform, normalize_rotation,
                                parse_rate, parse_sar)


class TestDisplayTransform(unittest.TestCase):
    def test_rotation_90_maps_coded_rect_to_verified_display_rect(self):
        # Fixture display_rot: coded card rect (20,60,300,180) in 320x240.
        tr = DisplayTransform(path="x.mp4", coded_w=320, coded_h=240, rotation=90)
        self.assertEqual((tr.disp_w, tr.disp_h), (240, 320))
        coded = (20 / 320, 60 / 240, 300 / 320, 180 / 240)
        disp = tr.map_rect_to_display(coded)
        # Empirically verified against ffmpeg autorotate + transpose=2.
        for got, want in zip(disp, (0.25, 0.0625, 0.75, 0.9375)):
            self.assertAlmostEqual(got, want, places=6)
        chain = tr.filter_chain(384, tr.out_height(384), "gray")
        self.assertIn("transpose=2", chain)
        self.assertEqual(tr.out_height(384), 512)

    def test_rotation_270_and_180(self):
        tr270 = DisplayTransform(path="x", coded_w=320, coded_h=240, rotation=270)
        self.assertEqual((tr270.disp_w, tr270.disp_h), (240, 320))
        self.assertIn("transpose=1", tr270.filter_chain(100, 132, "gray"))
        # coded TL corner (0,0) maps to display TR (1,0) for R=270.
        l, t, r, b = tr270.map_rect_to_display((0.0, 0.0, 1.0, 1.0))
        self.assertEqual((l, t, r, b), (0.0, 0.0, 1.0, 1.0))  # full frame stays full

        tr180 = DisplayTransform(path="x", coded_w=100, coded_h=50, rotation=180)
        self.assertIn("transpose=1,transpose=1", tr180.filter_chain(100, 50, "gray"))
        mapped = tr180.map_rect_to_display((0.1, 0.2, 0.4, 0.6))
        self.assertAlmostEqual(mapped[0], 1 - 0.4)
        self.assertAlmostEqual(mapped[1], 1 - 0.6)
        self.assertAlmostEqual(mapped[2], 1 - 0.1)
        self.assertAlmostEqual(mapped[3], 1 - 0.2)

    def test_negative_rotation_normalizes(self):
        self.assertEqual(normalize_rotation(-90), 270)
        self.assertEqual(normalize_rotation(90), 90)
        self.assertEqual(normalize_rotation(None), 0)
        self.assertEqual(normalize_rotation(180), 180)

    def test_sar_stretch(self):
        tr = DisplayTransform(path="x", coded_w=720, coded_h=576,
                              sar_num=16, sar_den=15)
        self.assertEqual(tr.sar_stretched_w, 768)
        self.assertEqual((tr.disp_w, tr.disp_h), (768, 576))
        chain = tr.filter_chain(384, tr.out_height(384), "gray")
        self.assertTrue(chain.startswith("scale=768:576"))
        # normalized fractions unchanged by uniform SAR stretch
        rect = (0.0, 72 / 576, 1.0, 504 / 576)
        self.assertEqual(tr.map_rect_to_display(rect), rect)

    def test_rate_and_sar_parsing(self):
        self.assertAlmostEqual(parse_rate("30000/1001"), 29.970029, places=4)
        self.assertEqual(parse_rate("25"), 25.0)
        self.assertEqual(parse_sar("16:15"), (16, 15))
        self.assertEqual(parse_sar("0:1"), (1, 1))
        self.assertEqual(parse_sar(None), (1, 1))


if __name__ == "__main__":
    unittest.main()
