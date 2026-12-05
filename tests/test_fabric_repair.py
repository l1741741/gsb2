"""fabric_repair 核心行为单元测试：python -m unittest discover -s tests"""
from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from fabric_repair.engine import RepairConfig, repair_image  # noqa: E402
from fabric_repair.analysis import line_x_at_y  # noqa: E402
from fabric_repair.imaging import parse_box, load_mask, save_mask, load_rgb, save_rgb  # noqa: E402


def make_textured_image(h=96, w=96, seed=1, two_zones=True):
    rng = np.random.default_rng(seed)
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    phi = np.deg2rad(35.0)
    q = xx * (-np.sin(phi)) + yy * np.cos(phi)
    weave = np.sin(2 * np.pi * q / 7.0) * 10.0
    img = np.zeros((h, w, 3), np.float32)
    if two_zones:
        base = np.where((xx < w // 2)[..., None],
                        np.array([52, 66, 92], np.float32),
                        np.array([178, 162, 128], np.float32))
        seam = np.exp(-((xx - w // 2) / 1.5) ** 2)
        base = base * (1 - 0.4 * seam[..., None])
    else:
        base = np.full((h, w, 3), 110, np.float32)
    img[:] = base + weave[..., None] * 0.9 + rng.normal(0, 1.2, (h, w, 3))
    return np.clip(img, 0, 255).astype(np.uint8)


class ImagingTests(unittest.TestCase):
    def test_parse_box(self):
        self.assertEqual(parse_box("10,20,30,40").as_tuple(), (10, 20, 30, 40))
        self.assertEqual(parse_box(" 1, 2 , 3 ,4 ").as_tuple(), (1, 2, 3, 4))
        for bad in ["1,2,3", "1,2,0,4", "a,b,c,d"]:
            with self.assertRaises(ValueError):
                parse_box(bad)

    def test_png_roundtrip_and_mask(self):
        with tempfile.TemporaryDirectory() as td:
            td = Path(td)
            rgb = make_textured_image()
            p = td / "a.png"
            save_rgb(p, rgb)
            self.assertTrue(np.array_equal(load_rgb(p), rgb))
            m = np.zeros((96, 96), bool)
            m[10:20, 10:30] = True
            mp = td / "m.png"
            save_mask(mp, m)
            self.assertTrue(np.array_equal(load_mask(mp, shape=(96, 96)), m))
            with self.assertRaises(ValueError):
                load_mask(mp, shape=(80, 80))


class EngineContractTests(unittest.TestCase):
    def test_outside_mask_pixels_unchanged(self):
        rgb = make_textured_image()
        mask = np.zeros(rgb.shape[:2], bool)
        mask[:, 46:50] = True          # 贯穿上下边的细条
        mask[30:34, 10:40] = True      # 另一处不连通细条
        cfg = RepairConfig(patch_size=11, candidates=1, seed=42)
        outcome = repair_image(rgb, mask, cfg=cfg)
        out = outcome.results[0].rgb
        self.assertEqual(out.shape, rgb.shape)
        self.assertTrue(
            np.array_equal(out[~mask], rgb[~mask]),
            "遮罩外像素必须与输入逐像素一致",
        )
        self.assertEqual(outcome.results[0].unfilled.sum(), 0,
                         "充足素材下不应有未补像素")

    def test_border_touching_multiple_components(self):
        rgb = make_textured_image(h=120, w=120, seed=2)
        mask = np.zeros(rgb.shape[:2], bool)
        mask[0:120, 10:13] = True       # 竖条：触上下边
        mask[100:104, 40:120] = True     # 横条：触右边，与竖条不相交
        cfg = RepairConfig(patch_size=11)
        outcome = repair_image(rgb, mask, cfg=cfg)
        comps = outcome.components
        self.assertGreaterEqual(len(comps), 2)
        touched = {s for c in comps for s in c.touches}
        self.assertIn("top", touched)
        self.assertIn("bottom", touched)
        self.assertIn("right", touched)
        self.assertEqual(outcome.results[0].unfilled.sum(), 0)

    def test_insufficient_source_outputs_unfilled_mask(self):
        rgb = make_textured_image(h=96, w=96, two_zones=False, seed=3)
        mask = np.zeros(rgb.shape[:2], bool)
        mask[:, 8:] = True              # 已知区只有 8px 窄条
        cfg = RepairConfig(patch_size=15)
        outcome = repair_image(rgb, mask, cfg=cfg)
        res = outcome.results[0]
        self.assertTrue(np.array_equal(res.unfilled, mask),
                        "没有完整源块时应把全部遮罩位置输出为未补")
        self.assertEqual(outcome.analysis["pool_px"], 8 * 96)

    def test_two_zones_and_line_detected(self):
        rgb = make_textured_image()
        mask = np.zeros(rgb.shape[:2], bool)
        # 细划痕跨过中间分区线
        for y in range(40, 60):
            x = 44 + int(round((y - 40) * 0.6))
            mask[y, x:x + 2] = True
        cfg = RepairConfig(patch_size=11)
        outcome = repair_image(rgb, mask, cfg=cfg)
        self.assertGreaterEqual(len(outcome.lines), 1)
        line = outcome.lines[0]
        self.assertAlmostEqual(line.angle_deg, 90.0, delta=4)
        self.assertAlmostEqual(line_x_at_y(line, 48), 48, delta=5)
        self.assertEqual(outcome.results[0].unfilled.sum(), 0)

    def test_ref_box_restricts_pool(self):
        rgb = make_textured_image()
        mask = np.zeros(rgb.shape[:2], bool)
        mask[40:60, 40:60] = True
        refs = [parse_box("60,60,24,24")]
        cfg = RepairConfig(patch_size=9)
        outcome = repair_image(rgb, mask, refs=refs, cfg=cfg)
        self.assertEqual(len(outcome.ref_boxes_used), 1)
        pool = outcome.pool
        self.assertEqual(int(pool.sum()), 24 * 24)
        self.assertTrue(pool[60:84, 60:84].all())
        self.assertEqual(int(pool[0:60, :].sum()), 0)
        self.assertEqual(outcome.results[0].unfilled.sum(), 0)


if __name__ == "__main__":
    unittest.main(verbosity=2)
