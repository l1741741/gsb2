"""测量管线核心测试: 方向、ESF、MTF50、质量门限与对照关系。

对应需求第 2/3/5 条:
  - 近水平/近垂直、两种极性都可测;
  - 对比不足/饱和/双条边判不可测;
  - 更重模糊 -> 更低 MTF50; 反极性与亚像素平移的差异可量化且很小。
"""

import unittest
from pathlib import Path

import numpy as np

from sfrtool.analyze import analyze_region
from sfrtool.config import MeasurementConfig
from sfrtool.io import ROI, GrayImage
from sfrtool.synth import gaussian_edge_plane, theoretical_mtf50

CFG = MeasurementConfig()
SQUARE = ROI("R", 30, 30, 196, 196)


def _img(plane: np.ndarray) -> GrayImage:
    return GrayImage(plane, plane, 1.0, 8, Path("synthetic"))


class TestEdgeGeometry(unittest.TestCase):
    def test_vertical_and_horizontal_orientations(self):
        pv = gaussian_edge_plane(256, 256, angle_deg=8.0, sigma_px=1.0, seed=1)
        ph = pv.T
        rv = analyze_region(_img(pv), SQUARE, CFG)
        rh = analyze_region(_img(ph), ROI("H", 30, 30, 196, 196), CFG)
        self.assertTrue(rv.measurable, rv.reasons)
        self.assertTrue(rh.measurable, rh.reasons)
        self.assertEqual(rv.fit.orientation, "vertical")
        self.assertEqual(rh.fit.orientation, "horizontal")
        # 转置对称: 两个方向测得的 MTF50 应完全一致。
        self.assertAlmostEqual(rv.mtf.mtf50_cpp, rh.mtf.mtf50_cpp, places=8)
        self.assertAlmostEqual(rv.fit.angle_deg, 8.0, places=1)

    def test_both_polarities(self):
        up = gaussian_edge_plane(256, 256, 5.0, 1.0, seed=7)
        down = gaussian_edge_plane(256, 256, 5.0, 1.0,
                                   polarity="light_to_dark", seed=7)
        ru = analyze_region(_img(up), SQUARE, CFG)
        rd = analyze_region(_img(down), SQUARE, CFG)
        self.assertTrue(ru.measurable and rd.measurable)
        self.assertEqual(ru.mtf.polarity, "dark_to_light")
        self.assertEqual(rd.mtf.polarity, "light_to_dark")
        # 同噪声实现下, 极性差异应在 2% 以内。
        rel = abs(ru.mtf.mtf50_cpp - rd.mtf.mtf50_cpp) / ru.mtf.mtf50_cpp
        self.assertLess(rel, 0.02)

    def test_angle_limit_rejected(self):
        plane = gaussian_edge_plane(300, 300, angle_deg=14.0, sigma_px=1.0, seed=3)
        r = analyze_region(_img(plane), ROI("X", 20, 20, 260, 260), CFG)
        self.assertFalse(r.measurable)
        self.assertTrue(any("夹角" in why for why in r.reasons))


class TestESFAndMTF(unittest.TestCase):
    def test_mtf50_matches_gaussian_theory(self):
        for sigma in (1.0, 2.0):
            plane = gaussian_edge_plane(256, 256, 5.0, sigma, seed=11)
            r = analyze_region(_img(plane), SQUARE, CFG)
            self.assertTrue(r.measurable, r.reasons)
            expect = theoretical_mtf50(sigma)
            self.assertAlmostEqual(r.mtf.mtf50_cpp, expect,
                                   delta=0.10 * expect)
            # 频率口径: 不超过奈奎斯特, 频率点升序。
            self.assertLessEqual(r.mtf.usable_frequency_cpp, 0.5 + 1e-12)
            self.assertTrue(np.all(np.diff(r.mtf.frequency_cpp) > 0))

    def test_heavier_blur_lower_mtf50(self):
        sharp = analyze_region(
            _img(gaussian_edge_plane(256, 256, 5.0, 1.0, seed=5)), SQUARE, CFG)
        blur = analyze_region(
            _img(gaussian_edge_plane(256, 256, 5.0, 2.0, seed=5)), SQUARE, CFG)
        self.assertTrue(sharp.measurable and blur.measurable)
        self.assertLess(blur.mtf.mtf50_cpp, sharp.mtf.mtf50_cpp)

    def test_subpixel_shift_quantified(self):
        base = gaussian_edge_plane(256, 256, 5.0, 1.0, seed=9)
        shifted = gaussian_edge_plane(256, 256, 5.0, 1.0,
                                      subpixel_shift_x=0.6, seed=9)
        rb = analyze_region(_img(base), SQUARE, CFG)
        rs = analyze_region(_img(shifted), SQUARE, CFG)
        # 网格右移 0.6 <=> 边截距左移 0.6。
        self.assertAlmostEqual(rs.fit.intercept - rb.fit.intercept,
                               -0.6, delta=0.15)
        rel = abs(rs.mtf.mtf50_cpp - rb.mtf.mtf50_cpp) / rb.mtf.mtf50_cpp
        self.assertLess(rel, 0.03)

    def test_mtf50_not_reached_state_preserved(self):
        plane = gaussian_edge_plane(256, 256, 5.0, sigma_px=0.4,
                                    noise_sigma=0.001, seed=4)
        r = analyze_region(_img(plane), SQUARE, CFG)
        self.assertTrue(r.measurable)
        self.assertIsNone(r.mtf.mtf50_cpp)
        self.assertEqual(r.mtf.mtf50_status, "not_reached_in_usable_range")
        self.assertTrue(r.warnings)

    def test_esf_valid_range_and_counts(self):
        r = analyze_region(
            _img(gaussian_edge_plane(256, 256, 8.0, 1.0, seed=1)), SQUARE, CFG)
        self.assertTrue(r.measurable, r.reasons)
        lo, hi = r.esf.valid_range_px
        self.assertLess(lo, 0.0 < hi)
        self.assertGreaterEqual(r.esf.n_valid_bins, CFG.min_valid_bins)
        self.assertTrue(np.all(r.esf.count >= CFG.min_bin_count))
        # 箱间距 = 1/q 像素。
        step = r.esf.bin_centers[1] - r.esf.bin_centers[0]
        self.assertAlmostEqual(step, 1.0 / CFG.bins_per_pixel, places=6)


class TestQualityGates(unittest.TestCase):
    def test_low_contrast(self):
        plane = gaussian_edge_plane(128, 128, 5.0, 1.0,
                                    dark=0.45, light=0.52,
                                    noise_sigma=0.002, seed=2)
        r = analyze_region(_img(plane), ROI("LC", 16, 16, 96, 96), CFG)
        self.assertFalse(r.measurable)
        self.assertTrue(any("对比不足" in w for w in r.reasons))

    def test_saturation(self):
        plane = gaussian_edge_plane(256, 256, 5.0, 1.0,
                                    dark=-0.02, light=1.02, clip=True, seed=6)
        r = analyze_region(_img(plane), SQUARE, CFG)
        self.assertFalse(r.measurable)
        self.assertTrue(any("饱和" in w for w in r.reasons))

    def test_double_edge(self):
        plane = gaussian_edge_plane(
            256, 256, 5.0, 1.0,
            second_edge={"offset_px": 6.0, "amplitude": 0.8}, seed=8)
        r = analyze_region(_img(plane), SQUARE, CFG)
        self.assertFalse(r.measurable)
        self.assertTrue(any("两条" in w for w in r.reasons))

    def test_flat_field_and_small_roi(self):
        flat = np.full((100, 100), 0.5)
        r = analyze_region(_img(flat), ROI("F", 10, 10, 80, 80), CFG)
        self.assertFalse(r.measurable)
        r2 = analyze_region(_img(flat), ROI("S", 0, 0, 5, 40), CFG)
        self.assertFalse(r2.measurable)

    def test_side_stats_populated(self):
        r = analyze_region(
            _img(gaussian_edge_plane(256, 256, 5.0, 1.0, seed=12)), SQUARE, CFG)
        self.assertTrue(r.measurable)
        self.assertIsNotNone(r.quality.dark)
        self.assertIsNotNone(r.quality.light)
        self.assertLess(r.quality.dark.median, r.quality.light.median)
        self.assertGreater(r.quality.dark.n_pixels, 0)
        self.assertGreater(r.quality.light.n_pixels, 0)


if __name__ == "__main__":
    unittest.main()
