"""colorcal 单元测试：表格解析、颜色色差、质量判定、模型拟合、
Alpha 保留、超范围统计，以及合成数据上的端到端集成。

运行：
    .venv/bin/python -m unittest discover -s tests -v
"""
from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from colorcal.chart import Chart, Patch, load_chart, write_chart_csv  # noqa: E402
from colorcal.colorspace import delta_e2000, rgb_to_lab  # noqa: E402
from colorcal.imaging import load_png, save_png  # noqa: E402
from colorcal.model import (CorrectionModel, InsufficientSamplesError,  # noqa: E402
                            fit_correction)
from colorcal.pipeline import _gamut_stats, apply_correction, calibrate  # noqa: E402
from colorcal.quality import QualityThresholds, evaluate_chart  # noqa: E402
from colorcal.sample import sample_chart  # noqa: E402
from colorcal.synth import (add_specular_blob, card_geometry,  # noqa: E402
                            write_demo_dataset)


def _chart_with_single_patch(reference=(120, 130, 140), rect=(20, 20, 80, 80),
                             role="fit", pid="T1") -> Chart:
    return Chart(chart_id="t", patches=(
        Patch(id=pid, name="test", reference=reference, rect=rect, role=role),))


def _image_with_patch(fill=(120, 130, 140), size=(220, 220), rect=(20, 20, 80, 80)):
    rgb = np.full((size[1], size[0], 3), 200, dtype=np.uint8)
    x, y, w, h = rect
    rgb[y:y + h, x:x + w] = np.array(fill, dtype=np.uint8)
    return rgb


class TestChartIO(unittest.TestCase):
    def test_parse_json_and_csv_roundtrip(self):
        with tempfile.TemporaryDirectory() as td:
            td = Path(td)
            chart = Chart(chart_id="c1", patches=(
                Patch(id="P01", name="红", reference=(200, 30, 40),
                      rect=(1, 2, 30, 40), role="fit"),
                Patch(id="P02", name="灰", reference=(128, 128, 128),
                      rect=(5, 6, 10, 10), role="holdout"),
            ))
            csv_path = write_chart_csv(chart, td / "chart.csv")
            loaded = load_chart(csv_path)
            self.assertEqual(loaded.chart_id, "chart")  # CSV 用文件名作 id
            self.assertEqual(len(loaded.patches), 2)
            p1 = loaded.by_id("P01")
            self.assertEqual(p1.reference, (200, 30, 40))
            self.assertEqual(p1.rect, (1, 2, 30, 40))
            self.assertEqual(p1.role, "fit")
            p2 = loaded.by_id("P02")
            self.assertEqual(p2.reference, (128, 128, 128))
            self.assertEqual(p2.role, "holdout")

            json_path = td / "chart.json"
            json_path.write_text(
                '{"chart_id":"j","patches":['
                '{"id":"A","reference":"#00FF00","rect":[0,0,10,10]}]}',
                encoding="utf-8")
            jc = load_chart(json_path)
            self.assertEqual(jc.by_id("A").reference, (0, 255, 0))

    def test_duplicate_ids_rejected(self):
        with tempfile.TemporaryDirectory() as td:
            p = Path(td) / "bad.json"
            p.write_text('{"patches":['
                         '{"id":"X","reference":"#111111","rect":[0,0,1,1]},'
                         '{"id":"X","reference":"#222222","rect":[2,2,1,1]}]}',
                         encoding="utf-8")
            with self.assertRaises(Exception):
                load_chart(p)


class TestColorDeltaE(unittest.TestCase):
    def test_ciede2000_known_value(self):
        # Bruce Lindbloom 给出的 CIEDE2000 算例
        l1 = np.array([[50.0000, 2.6772, -79.7751]])
        l2 = np.array([[50.0000, 0.0000, -82.7485]])
        self.assertAlmostEqual(float(delta_e2000(l1, l2)[0]), 2.0425, delta=0.02)

    def test_identical_zero_and_black_white(self):
        lab = rgb_to_lab(np.array([[100, 150, 200]], dtype=float))
        self.assertAlmostEqual(float(delta_e2000(lab, lab)[0]), 0.0, places=6)
        dw = float(delta_e2000(
            rgb_to_lab(np.array([[255, 255, 255]], dtype=float)),
            rgb_to_lab(np.array([[0, 0, 0]], dtype=float)))[0])
        self.assertGreater(dw, 99.0)
        self.assertLess(dw, 101.0)
        self.assertAlmostEqual(float(rgb_to_lab(
            np.array([[255, 255, 255]], dtype=float))[0, 0]), 100.0, delta=0.5)


class TestQuality(unittest.TestCase):
    def _verdict(self, rgb, chart=None):
        chart = chart or _chart_with_single_patch()
        samples = sample_chart(chart, rgb, inset_frac=0.18)
        verdicts = evaluate_chart(samples, QualityThresholds())
        return verdicts["T1"], samples[0]

    def test_normal_flat_patch_usable(self):
        v, _ = self._verdict(_image_with_patch((120, 130, 140)))
        self.assertTrue(v.usable, v.reason_texts)

    def test_overexposed_white_patch(self):
        v, _ = self._verdict(_image_with_patch((255, 255, 255)))
        self.assertFalse(v.usable)
        self.assertIn("overexposed_clipped", v.reasons)

    def test_underexposed_dark_patch(self):
        v, _ = self._verdict(_image_with_patch((6, 6, 8)))
        self.assertFalse(v.usable)
        self.assertIn("underexposed", v.reasons)

    def test_specular_blob_on_colored_patch(self):
        rect = (20, 20, 80, 80)
        rgb = _image_with_patch((200, 116, 36), rect=rect)
        add_specular_blob(rgb, rect, peak=200.0, center=(0.45, 0.4),
                         radii=(0.5, 0.45))
        v, _ = self._verdict(rgb, _chart_with_single_patch(
            reference=(200, 116, 36), rect=rect))
        self.assertFalse(v.usable)
        self.assertIn("specular_highlight", v.reasons, v.reason_texts)

    def test_out_of_bounds_geometry(self):
        chart = _chart_with_single_patch(rect=(500, 500, 80, 80))
        rgb = np.full((220, 220, 3), 128, np.uint8)
        samples = sample_chart(chart, rgb)
        v = evaluate_chart(samples)["T1"]
        self.assertFalse(v.usable)
        self.assertIn("coords_out_of_bounds", v.reasons)


class TestModelFit(unittest.TestCase):
    def test_fit_recovers_known_affine(self):
        rng = np.random.default_rng(42)
        refs = rng.integers(30, 230, size=(8, 3))
        A_cam = np.array([[1.05, 0.02, 0.01], [0.02, 0.98, 0.02],
                          [0.01, 0.03, 1.06]])
        b_cam = np.array([3.0, 2.0, 4.0])
        rgb = np.full((500, 500, 3), 255, np.uint8)
        patches = []
        samples_input = []
        for i, ref in enumerate(refs):
            r, c = divmod(i, 4)
            rect = (40 + c * 110, 40 + r * 110, 80, 80)
            obs = np.clip(np.round(ref.astype(float) @ A_cam.T + b_cam),
                          0, 255).astype(np.uint8)
            x, y, w, h = rect
            rgb[y:y + h, x:x + w] = obs
            patches.append(Patch(id=f"P{i}", name=str(i),
                                 reference=tuple(int(v) for v in ref),
                                 rect=rect, role="fit"))
        chart = Chart(chart_id="affine", patches=tuple(patches))
        samples = sample_chart(chart, rgb, inset_frac=0.0)
        model = fit_correction(samples, min_samples=4)
        for s in samples:
            corr = model.apply_patch_color(s.stats.median)
            err = np.max(np.abs(corr - np.asarray(s.patch.reference)))
            self.assertLess(err, 1.5, f"{s.patch.id} err={err}")

    def test_too_few_samples_raises(self):
        chart = _chart_with_single_patch()
        rgb = _image_with_patch()
        samples = sample_chart(chart, rgb)
        with self.assertRaises(InsufficientSamplesError):
            fit_correction(samples[:1], min_samples=6)

    def test_rank_deficient_raises(self):
        # 4 个色块观测色完全相同 -> 设计矩阵秩不足
        rgb = np.full((300, 300, 3), 128, np.uint8)
        patches = []
        for i in range(4):
            rect = (20 + i * 60, 20, 40, 40)
            patches.append(Patch(id=f"Q{i}", name=str(i),
                                 reference=(10 * i, 20 * i, 30 * i),
                                 rect=rect))
        chart = Chart(chart_id="rank", patches=tuple(patches))
        samples = sample_chart(chart, rgb, inset_frac=0.0)
        with self.assertRaises(InsufficientSamplesError):
            fit_correction(samples, min_samples=4)


class TestAlphaAndGamut(unittest.TestCase):
    def test_alpha_byte_passthrough_and_size(self):
        with tempfile.TemporaryDirectory() as td:
            td = Path(td)
            rng = np.random.default_rng(0)
            rgb = rng.integers(0, 255, (64, 80, 3), dtype=np.uint8)
            alpha = np.full((64, 80), 255, dtype=np.uint8)
            alpha[:32, :] = 0
            src = td / "a.png"
            save_png(src, rgb, alpha=alpha)
            loaded = load_png(src)
            self.assertTrue(loaded.has_alpha)
            model = CorrectionModel(A=np.eye(3), b=np.zeros(3))
            out = model.apply(loaded.rgb)
            clipped, mask, stats = _gamut_stats(out, loaded.alpha)
            dst = td / "b.png"
            save_png(dst, clipped, alpha=loaded.alpha)
            reloaded = load_png(dst)
            self.assertEqual((reloaded.width, reloaded.height), (80, 64))
            self.assertIsNotNone(reloaded.alpha)
            np.testing.assert_array_equal(reloaded.alpha, alpha)
            np.testing.assert_array_equal(reloaded.rgb, clipped)

    def test_gamut_stats_flags_out_of_cube(self):
        f = np.zeros((4, 4, 3), dtype=np.float64)
        f[0, 0] = [-5, 128, 300]
        f[1, 1] = [128, 260, 128]
        alpha = np.full((4, 4), 255, np.uint8)
        alpha[0, 0] = 0  # 该超范围像素在透明区
        _clipped, mask, stats = _gamut_stats(f, alpha)
        self.assertEqual(stats["out_of_range_pixels"], 2)
        self.assertEqual(stats["out_of_range_pixels_alpha_gt0"], 1)
        self.assertTrue(mask[0, 0] and mask[1, 1])


class TestSyntheticIntegration(unittest.TestCase):
    """在临时目录生成全套合成数据，跑 calibrate + gray apply 全流程。"""

    def test_demo_pipeline(self):
        with tempfile.TemporaryDirectory() as td:
            ds = write_demo_dataset(Path(td) / "demo")
            cal_dir = Path(td) / "cal"
            summary = calibrate(
                ds.charts["ref_csv"], ds.images["ref"], cal_dir,
                min_samples=6)
            self.assertEqual(summary["counts"]["fit"], 18)
            self.assertEqual(summary["counts"]["holdout"], 3)
            self.assertEqual(summary["counts"]["excluded"], 3)
            self.assertLess(summary["holdout_metrics"]["de2000_mean"], 1.5)
            self.assertTrue((cal_dir / "calibration.json").exists())
            self.assertTrue((cal_dir / "gamut.png").exists())

            app_dir = Path(td) / "app"
            result = apply_correction(
                cal_dir / "calibration.json", ds.charts["exposure"],
                ds.images["exposure"], app_dir, exposure_mode="gray")
            row = result["row"]
            self.assertAlmostEqual(row["exposure_drift_gain"], 0.66, delta=0.12)
            self.assertLess(row["holdout_de2000_mean"], 4.0)
            self.assertTrue((app_dir / "photo_exposure.summary.json").exists())
            self.assertTrue((app_dir / "photo_exposure.patch_report.csv").exists())


if __name__ == "__main__":
    unittest.main(verbosity=2)
