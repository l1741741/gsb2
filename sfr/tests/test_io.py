"""8/16 位线性灰度 PNG 与标注文件的读写测试。"""

import json
import unittest
from pathlib import Path

import numpy as np
from PIL import Image

from sfrtool.io import (ROI, load_gray_png, load_rois, save_gray_png,
                        save_rois_json)


class TestGrayPngIO(unittest.TestCase):
    def setUp(self):
        import tempfile
        self.tmp = Path(tempfile.mkdtemp(prefix="sfr_test_"))

    def test_8bit_roundtrip(self):
        rng = np.random.default_rng(0)
        plane = rng.random((40, 60))
        p = save_gray_png(self.tmp / "g8.png", plane, bit_depth=8)
        img = load_gray_png(p)
        self.assertEqual(img.bit_depth, 8)
        self.assertEqual(img.max_value, 255.0)
        self.assertEqual(img.shape, (40, 60))
        # 8 位量化误差不超过半个码值 (归一化 ~0.002)。
        self.assertLess(np.max(np.abs(img.norm - plane)), 2.0 / 255.0)

    def test_16bit_roundtrip(self):
        rng = np.random.default_rng(1)
        plane = rng.random((40, 60))
        p = save_gray_png(self.tmp / "g16.png", plane, bit_depth=16)
        img = load_gray_png(p)
        self.assertEqual(img.bit_depth, 16)
        self.assertEqual(img.max_value, 65535.0)
        back = np.asarray(Image.open(p))
        self.assertEqual(back.dtype, np.uint16)
        # 16 位量化误差极小。
        self.assertLess(np.max(np.abs(img.norm - plane)), 2.0 / 65535.0)

    def test_reject_rgb_and_palette(self):
        rgb = np.zeros((16, 16, 3), dtype=np.uint8)
        p = self.tmp / "rgb.png"
        Image.fromarray(rgb).save(p)
        with self.assertRaises(ValueError):
            load_gray_png(p)
        pal = self.tmp / "pal.png"
        Image.fromarray(np.zeros((16, 16), np.uint8), "L").convert("P").save(pal)
        with self.assertRaises(ValueError):
            load_gray_png(pal)

    def test_16bit_extreme_values_preserved(self):
        plane = np.zeros((8, 8))
        plane[0, 0] = 1.0
        plane[1, 1] = 0.0
        p = save_gray_png(self.tmp / "ext.png", plane, bit_depth=16)
        img = load_gray_png(p)
        self.assertAlmostEqual(img.norm[0, 0], 1.0)
        self.assertAlmostEqual(img.norm[1, 1], 0.0)


class TestROIIO(unittest.TestCase):
    def setUp(self):
        import tempfile
        self.tmp = Path(tempfile.mkdtemp(prefix="sfr_roi_"))

    def test_json_roundtrip_and_autoid(self):
        rois = [ROI("A", 1, 2, 10, 20, "note"), ROI("B", 5, 6, 30, 40)]
        p = save_rois_json(self.tmp / "r.json", rois)
        loaded = load_rois(p)
        self.assertEqual([r.id for r in loaded], ["A", "B"])
        self.assertEqual(loaded[0].note, "note")
        self.assertEqual((loaded[1].x, loaded[1].width), (5, 30))

    def test_json_top_level_array_and_duplicate_id(self):
        p = self.tmp / "arr.json"
        p.write_text(json.dumps([{"x": 0, "y": 0, "width": 20, "height": 20}]),
                     encoding="utf-8")
        loaded = load_rois(p)
        self.assertEqual(loaded[0].id, "ROI01")
        bad = self.tmp / "dup.json"
        bad.write_text(json.dumps({"rois": [
            {"id": "X", "x": 0, "y": 0, "width": 20, "height": 20},
            {"id": "X", "x": 5, "y": 5, "width": 20, "height": 20}]}),
            encoding="utf-8")
        with self.assertRaises(ValueError):
            load_rois(bad)

    def test_csv_format(self):
        p = self.tmp / "r.csv"
        p.write_text(
            "id,x,y,width,height,note\n"
            "C1,10,12,100,80,center\n,0,0,40,40,auto\n",
            encoding="utf-8")
        rois = load_rois(p)
        self.assertEqual([r.id for r in rois], ["C1", "ROI02"])
        self.assertEqual(rois[0].height, 80)


if __name__ == "__main__":
    unittest.main()
