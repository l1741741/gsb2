"""纯函数与边界条件的轻量单元测试（不依赖 ffmpeg 产物）。"""

from __future__ import annotations

import unittest

from lumastab.analyze import (
    mad,
    median,
    weighted_median,
    weighted_quantile,
)
from lumastab.apply import _lut
from lumastab.config import RangeSpec, load_ranges
from lumastab.font5x7 import draw_text, text_width


class StatsTests(unittest.TestCase):
    def test_median_odd_even(self):
        self.assertEqual(median([3, 1, 2]), 2)
        self.assertEqual(median([4, 1, 3, 2]), 2.5)

    def test_mad(self):
        # 中位数 2，绝对偏差 [0,1,1]，中位数为 1
        self.assertEqual(mad([1, 2, 3], 2), 1)

    def test_weighted_quantile_monotonic(self):
        pairs = [(1.0, 1), (2.0, 1), (3.0, 1)]
        self.assertEqual(weighted_quantile(pairs, 0.0), 1.0)
        self.assertEqual(weighted_quantile(pairs, 1.0), 3.0)
        self.assertEqual(weighted_median(pairs), 2.0)

    def test_weighted_median_skewed_weights(self):
        # 权重全压在 5 上，中位数应为 5
        self.assertEqual(weighted_median([(1.0, 1), (5.0, 100)]), 5.0)


class LutTests(unittest.TestCase):
    def test_identity_lut(self):
        self.assertEqual(_lut(1.0), bytes(range(256)))

    def test_lut_clips_at_255(self):
        lut = _lut(2.0)
        self.assertEqual(lut[0], 0)
        self.assertEqual(lut[128], 255)
        self.assertEqual(lut[255], 255)
        self.assertTrue(all(0 <= v <= 255 for v in lut))

    def test_lut_rounding(self):
        # 0.5 缩放，int(v*scale + 0.5) 做四舍五入
        lut = _lut(0.5)
        self.assertEqual(lut[10], 5)   # 5.0 + 0.5 -> 5
        self.assertEqual(lut[3], 2)    # 1.5 + 0.5 -> 2
        self.assertEqual(lut[1], 1)    # 0.5 + 0.5 -> 1
        self.assertEqual(lut[0], 0)


class FontTests(unittest.TestCase):
    def test_text_width(self):
        self.assertEqual(text_width("AB", scale=1), 2 * 6)
        self.assertEqual(text_width("AB", scale=2), 2 * 12)

    def test_draw_text_paints_pixels(self):
        w, h = 60, 12
        frame = bytearray(w * h * 3)
        draw_text(frame, w, h, "7", 2, 2, (255, 255, 255))
        self.assertGreater(sum(frame), 0)

    def test_draw_text_out_of_bounds_safe(self):
        w, h = 4, 4
        frame = bytearray(w * h * 3)
        # 越界不应抛异常
        draw_text(frame, w, h, "99", 0, 0, (255, 255, 255))


class RangeValidationTests(unittest.TestCase):
    def test_alias_and_sort(self):
        import tempfile
        from pathlib import Path
        with tempfile.NamedTemporaryFile(
            "w", suffix=".csv", delete=False, encoding="utf-8"
        ) as f:
            f.write("start,end,type,note\n")
            f.write("10,12,渐变,r\n")
            f.write("2,2,镜头,c\n")
            path = Path(f.name)
        specs = load_ranges(path, 100)
        # 按 start 排序：2(shot) 在 10(ramp) 前
        self.assertEqual([(s.start, s.type) for s in specs],
                         [(2, "shot"), (10, "ramp")])

    def test_bad_type_raises(self):
        import tempfile
        from pathlib import Path
        with tempfile.NamedTemporaryFile(
            "w", suffix=".csv", delete=False, encoding="utf-8"
        ) as f:
            f.write("start,end,type,note\n0,4,unknown,x\n")
            path = Path(f.name)
        with self.assertRaises(ValueError):
            load_ranges(path, 100)


if __name__ == "__main__":
    unittest.main(verbosity=2)
