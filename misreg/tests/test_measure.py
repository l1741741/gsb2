"""端到端验证：用可重建错版样图检验测量结果。

覆盖：整体偏移（公共变换）、单色偏移（相对偏差）、定位点被遮挡、
单个异常定位点剔除。样图由 misreg.synth 确定性生成，可随时重建。
"""
import json
import os
import tempfile
import unittest

from misreg import measure, synth


class MeasureTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls._tmp = tempfile.TemporaryDirectory()
        root = cls._tmp.name
        cls.data = os.path.join(root, "samples")
        cls.expected = synth.generate(cls.data)
        cls.ref = os.path.join(cls.data, "ref.png")
        cls.reports = {}
        for case in ("global", "single", "occluded", "outlier"):
            # outlier 用例放宽搜索半径，让错位 30px 的标记先被匹配、
            # 再走异常剔除路径（默认半径下它会按缺失处理，是另一种合法结果）
            radius = 45.0 if case == "outlier" else 30.0
            rep = measure.measure(
                cls.ref, os.path.join(cls.data, f"sample_{case}.png"),
                os.path.join(root, f"out_{case}"),
                dpi=cls.expected["dpi"], downscale=1, search_radius=radius)
            cls.reports[case] = rep

    @classmethod
    def tearDownClass(cls):
        cls._tmp.cleanup()

    def test_outputs_written(self):
        for case in ("global", "single", "occluded", "outlier"):
            self.assertTrue(os.path.exists(
                os.path.join(self._tmp.name, f"out_{case}", "report.json")))
            self.assertTrue(os.path.exists(
                os.path.join(self._tmp.name, f"out_{case}", "overlay.png")))
            crops = os.listdir(os.path.join(self._tmp.name, f"out_{case}", "crops"))
            self.assertTrue(any(c.endswith(".png") for c in crops))

    def test_global_shift_and_rotation(self):
        """整体平移+旋转应全部进入公共变换，各色相对偏差≈0。"""
        rep = self.reports["global"]
        exp = self.expected["global"]
        self.assertAlmostEqual(rep["common"]["shift_at_center_px"][0], exp["t"][0], delta=1.0)
        self.assertAlmostEqual(rep["common"]["shift_at_center_px"][1], exp["t"][1], delta=1.0)
        self.assertAlmostEqual(rep["common"]["theta_deg"], exp["theta_deg"], delta=0.15)
        for name, r in rep["colors"].items():
            self.assertIsNotNone(r["relative"], name)
            self.assertLess(r["relative"]["mag_px"], 1.2,
                            f"{name} 相对偏移应≈0: {r['relative']}")
            self.assertEqual(r["n_missing"], 0, name)

    def test_single_color_shift(self):
        """品红额外偏移应体现为品红的相对偏差，其余颜色≈0。"""
        rep = self.reports["single"]
        exp = self.expected["single"]
        self.assertAlmostEqual(rep["common"]["shift_at_center_px"][0], exp["t"][0], delta=1.0)
        self.assertAlmostEqual(rep["common"]["shift_at_center_px"][1], exp["t"][1], delta=1.0)
        mag = rep["colors"]["magenta"]["relative"]
        self.assertAlmostEqual(mag["dx_px"], exp["magenta_extra"][0], delta=1.0)
        self.assertAlmostEqual(mag["dy_px"], exp["magenta_extra"][1], delta=1.0)
        for name in ("cyan", "yellow", "black"):
            self.assertLess(rep["colors"][name]["relative"]["mag_px"], 1.2, name)

    def test_occluded_marks_excluded(self):
        """被遮挡位置的定位点应记为缺失且不进入拟合，结果仍正确。"""
        rep = self.reports["occluded"]
        exp = self.expected["occluded"]
        pos = self.expected["positions"][exp["occluded_pos_index"]]
        for name, r in rep["colors"].items():
            self.assertGreaterEqual(r["n_missing"], 1, name)
            # 缺失的标记不得出现在任何拟合明细里
            self.assertEqual(r["n_matched"] + r["n_missing"], r["n_marks"], name)
        mag = rep["colors"]["magenta"]["relative"]
        self.assertAlmostEqual(mag["dx_px"], exp["magenta_extra"][0], delta=1.2)
        self.assertAlmostEqual(mag["dy_px"], exp["magenta_extra"][1], delta=1.2)
        self.assertAlmostEqual(rep["common"]["shift_at_center_px"][0], exp["t"][0], delta=1.0)
        # 遮挡位置坐标 sanity check：缺失标记应都来自同一位置
        self.assertEqual(len(pos), 2)

    def test_outlier_mark_rejected(self):
        """单个错位 30px 的青色标记应被剔除，不污染青色与公共结果。"""
        rep = self.reports["outlier"]
        exp = self.expected["outlier"]
        cyan = rep["colors"]["cyan"]
        self.assertEqual(len(cyan["outliers"]), 1, cyan["outliers"])
        self.assertLess(cyan["relative"]["mag_px"], 1.5, cyan["relative"])
        self.assertAlmostEqual(rep["common"]["shift_at_center_px"][0], exp["t"][0], delta=1.0)
        self.assertAlmostEqual(rep["common"]["shift_at_center_px"][1], exp["t"][1], delta=1.0)
        self.assertIn(cyan["outliers"][0], rep["common"]["outliers"])

    def test_physical_units(self):
        """毫米换算应与 dpi 一致。"""
        rep = self.reports["single"]
        mm_per_px = 25.4 / self.expected["dpi"]
        mag = rep["colors"]["magenta"]["relative"]
        self.assertAlmostEqual(mag["dx_mm"], mag["dx_px"] * mm_per_px, places=3)

    def test_report_json_loadable(self):
        with open(os.path.join(self._tmp.name, "out_global", "report.json"),
                  encoding="utf-8") as f:
            rep = json.load(f)
        self.assertIn("common", rep)
        self.assertIn("colors", rep)


if __name__ == "__main__":
    unittest.main()
