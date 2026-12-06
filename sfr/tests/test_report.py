"""报告输出测试: 编号稳定、原始选框与有效采样范围保留、叠加图生成。"""

import csv
import json
import tempfile
import unittest
from pathlib import Path

import numpy as np
from PIL import Image

from sfrtool.analyze import analyze_region
from sfrtool.config import MeasurementConfig
from sfrtool.io import ROI, GrayImage, save_gray_png
from sfrtool.report import (SUMMARY_COLUMNS, write_overlay, write_region_csv,
                            write_summary_csv, write_summary_json)
from sfrtool.synth import gaussian_edge_plane

CFG = MeasurementConfig()


def _two_region_image() -> GrayImage:
    plane = gaussian_edge_plane(256, 256, 5.0, 1.0, seed=21)
    p = Path(tempfile.mkdtemp()) / "img.png"
    save_gray_png(p, plane, bit_depth=8)
    from sfrtool.io import load_gray_png
    return load_gray_png(p)


class TestReports(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="sfr_report_"))
        self.image = _two_region_image()
        # 同一条 5° 斜边上取两块大尺寸方形框 (小框会让边夹角估计超门限)。
        self.rois = [
            ROI("A", 20, 20, 120, 120, "first"),
            ROI("B", 110, 110, 120, 120, "second"),
        ]
        self.results = [analyze_region(self.image, r, CFG) for r in self.rois]
        for r in self.results:
            self.assertTrue(r.measurable, f"{r.roi.id}: {r.reasons}")

    def test_summary_csv_columns_and_id_order(self):
        p = write_summary_csv(self.tmp / "summary.csv", self.results)
        with p.open(encoding="utf-8") as f:
            rows = list(csv.DictReader(f))
        self.assertEqual([r["id"] for r in rows], ["A", "B"])
        self.assertEqual(list(rows[0].keys()), SUMMARY_COLUMNS)
        # 原始选框坐标必须原样保留。
        self.assertEqual((rows[0]["x"], rows[0]["y"],
                          rows[0]["width"], rows[0]["height"]),
                         ("20", "20", "120", "120"))
        # 有效采样范围写在汇总里。
        self.assertIn("[", rows[0]["esf_valid_range_px"])

    def test_id_stable_under_roi_reorder(self):
        reordered = [self.rois[1], self.rois[0]]
        results2 = [analyze_region(self.image, r, CFG) for r in reordered]
        d1 = {r.roi.id: r.to_summary_dict() for r in self.results}
        d2 = {r.roi.id: r.to_summary_dict() for r in results2}
        # 同一 id 在两种顺序下 MTF50 必须一致。
        self.assertEqual(d1["A"]["mtf50_cpp"], d2["A"]["mtf50_cpp"])
        self.assertEqual(d1["B"]["mtf50_cpp"], d2["B"]["mtf50_cpp"])

    def test_region_csv_has_esf_and_sfr_sections(self):
        p = write_region_csv(self.tmp, self.results[0], keep_pixels=True)
        text = p.read_text(encoding="utf-8")
        self.assertIn("section", text)
        self.assertIn("esf", text)
        self.assertIn("sfr", text)
        self.assertIn("pixel", text)          # --keep-pixels 原始点
        self.assertIn("distance_from_edge_px", text)
        self.assertIn("frequency_cycles_per_pixel", text)
        # 抬头保留原始选框。
        self.assertIn("# roi", text)

    def test_summary_json_contains_config_and_range(self):
        p = write_summary_json(self.tmp / "s.json", self.image, CFG, self.results)
        payload = json.loads(p.read_text(encoding="utf-8"))
        self.assertEqual(payload["frequency_unit"], "cycles_per_pixel")
        self.assertEqual(payload["reportable_frequency_range_cpp"],
                         [0.0, CFG.max_frequency_cpp])
        self.assertEqual(payload["image"]["bit_depth"], 8)
        self.assertEqual(len(payload["regions"]), 2)

    def test_overlay_image_created_and_annotated(self):
        p = write_overlay(self.tmp / "overlay.png", self.image, self.results)
        img = Image.open(p)
        self.assertEqual(img.mode, "RGB")
        arr = np.asarray(img)
        green = ((arr[:, :, 1] > 180) & (arr[:, :, 0] < 80)).sum()
        self.assertGreater(green, 0)

    def test_unmeasurable_region_still_writes_outputs(self):
        # 落到图像角落、压不到完整边的框 -> 几何阶段不可测。
        bad_roi = ROI("BAD", 0, 0, 40, 40)
        res = analyze_region(self.image, bad_roi, CFG)
        self.assertFalse(res.measurable)
        p = write_region_csv(self.tmp, res, keep_pixels=False)
        self.assertTrue(p.exists())
        p2 = write_overlay(self.tmp / "ov2.png", self.image,
                           self.results + [res])
        arr = np.asarray(Image.open(p2))
        red = ((arr[:, :, 0] > 180) & (arr[:, :, 1] < 80)).sum()
        self.assertGreater(red, 0)


if __name__ == "__main__":
    unittest.main()
