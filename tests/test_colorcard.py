"""端到端与单元测试。

直接运行：
    .venv/bin/python -I tests/test_colorcard.py
不依赖 pytest，只用标准库 unittest；合成数据在临时目录生成，与代码隔离。
"""

import json
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from colorcard import qc as qc_mod
from colorcard.apply import (
    correct_image,
    gamut_statistics,
    process_image,
    write_comparison,
    write_gamut_map,
)
from colorcard.calibrate import (
    load_parameters,
    run_calibration,
    run_check,
    save_parameters,
)
from colorcard.geometry import load_chart, sample_patches
from colorcard.imageio_ex import load_png, save_png
from colorcard.models import (
    MODEL_SPECS,
    CalibrationModel,
    InsufficientSamplesError,
    design_matrix,
    fit_model,
    load_references,
)
from colorcard.qc import QCConfig, REASON_TEXT, photometric_qc
from colorcard.synth import build_synthetic_dataset


class SynthFixture(unittest.TestCase):
    """每个测试类共享一份合成数据。"""

    @classmethod
    def setUpClass(cls):
        cls._tmp = tempfile.TemporaryDirectory()
        cls.tmp = Path(cls._tmp.name)
        cls.paths = build_synthetic_dataset(cls.tmp / "synth", bits=8)
        cls.chart = load_chart(cls.paths["chart"])
        cls.refs = load_references(cls.paths["references"])

    @classmethod
    def tearDownClass(cls):
        cls._tmp.cleanup()


class TestIOConventions(SynthFixture):
    def test_png_only_input(self):
        other = self.tmp / "x.jpg"
        other.write_bytes(b"not really")
        with self.assertRaises(ValueError):
            load_png(other)

    def test_rgb_roundtrip_preserves_size_mode(self):
        img = load_png(self.paths["exposure_shot"])
        self.assertIsNone(img.alpha)
        self.assertEqual(img.bits, 8)
        out = self.tmp / "io" / "rgb.png"
        save_png(out, img.rgb, None, bits=8)
        again = load_png(out)
        self.assertEqual(again.size, img.size)
        self.assertIsNone(again.alpha)
        self.assertEqual(again.mode_original, "RGB")

    def test_rgba_alpha_preserved_exactly(self):
        img = load_png(self.paths["reference_shot_rgba"])
        self.assertIsNotNone(img.alpha)
        out = self.tmp / "io" / "rgba.png"
        save_png(out, img.rgb, img.alpha, bits=8, mode_original="RGBA")
        again = load_png(out)
        self.assertEqual(again.mode_original, "RGBA")
        np.testing.assert_array_equal(
            np.round(img.alpha * 255), np.round(again.alpha * 255))
        # 全透明角仍然全透明
        self.assertEqual(again.alpha[-24:, -24:].max(), 0.0)

    def test_16bit_rgb_and_rgba_codec(self):
        rng = np.random.default_rng(1)
        rgb = rng.random((7, 11, 3))
        alpha = rng.random((7, 11))
        for has_a, data, a in [(False, rgb, None), (True, rgb, alpha)]:
            p = self.tmp / f"io/t16_{has_a}.png"
            save_png(p, data, a, bits=16,
                     mode_original="RGBA" if has_a else "RGB")
            back = load_png(p)
            self.assertEqual(back.bits, 16)
            self.assertEqual(back.size, (11, 7))
            self.assertLessEqual(np.abs(back.rgb - rgb).max(), 2 / 65535)
            if has_a:
                self.assertLessEqual(
                    np.abs(back.alpha - alpha).max(), 2 / 65535)

    def test_reference_scale_accepts_0_255_table(self):
        table = {
            "color_space": "sRGB",
            "encoding": "gamma-encoded",
            "value_range": [0, 255],
            "patches": [{"id": "01", "name": "x", "rgb": [255, 128, 0]}],
        }
        p = self.tmp / "refs255.json"
        p.write_text(json.dumps(table), encoding="utf-8")
        refs = load_references(p)
        np.testing.assert_allclose(refs["01"], [1.0, 128 / 255, 0.0])


class TestQualityControl(SynthFixture):
    def test_overexposed_and_highlight_detection(self):
        img = load_png(self.paths["exposure_shot"])
        samples = sample_patches(img.rgb, img.alpha, self.chart)
        qc = photometric_qc(samples)
        by_id = {q.id: q for q in qc}
        # 白块整块过曝
        self.assertFalse(by_id["19"].usable)
        self.assertIn("clipped_high", by_id["19"].reasons)
        # 深蓝块局部高光
        self.assertFalse(by_id["13"].usable)
        self.assertIn("specular_highlight", by_id["13"].reasons)
        self.assertIn("clipped_high", by_id["13"].reasons)
        # 正常色块通过
        self.assertTrue(by_id["01"].usable)
        # 每个剔除原因都有人类可读说明
        for q in qc:
            for r in q.reasons:
                self.assertIn(r, REASON_TEXT)

    def test_partial_transparency_rejected(self):
        img = load_png(self.paths["reference_shot_rgba"])
        # 把第一个色块一半区域改成半透明
        x0, y0, x1, y1 = self.chart[0].rect
        alpha = img.alpha.copy()
        alpha[y0:y1, x0:(x0 + x1) // 2] = 0.3
        samples = sample_patches(img.rgb, alpha, self.chart[:1])
        qc = photometric_qc(samples)
        self.assertFalse(qc[0].usable)
        self.assertIn("partially_transparent", qc[0].reasons)

    def test_no_opaque_pixels_when_rect_off_image(self):
        img = load_png(self.paths["exposure_shot"])
        from colorcard.geometry import Patch
        off = Patch(id="x", name="off",
                    rect=(img.size[0] + 10, img.size[1] + 10,
                          img.size[0] + 30, img.size[1] + 30))
        samples = sample_patches(img.rgb, img.alpha, [off])
        qc = photometric_qc(samples)
        self.assertFalse(qc[0].usable)
        self.assertEqual(qc[0].reasons, ["no_opaque_pixels"])

    def test_clipped_low_detection(self):
        # 构造一个整体压黑的块：触底像素比例超阈值
        cfg = QCConfig()
        rgb = np.zeros((40, 40, 3))
        rgb[0, 0] = 0.5  # 少量非黑像素
        alpha = np.ones((40, 40))
        from colorcard.geometry import Patch
        p = Patch(id="z", name="black", rect=(0, 0, 40, 40))
        samples = sample_patches(rgb, alpha, [p])
        qc = photometric_qc(samples, cfg)
        self.assertIn("clipped_low", qc[0].reasons)


class TestModels(SynthFixture):
    def test_design_matrix_shapes(self):
        x = np.random.default_rng(0).random((12, 3))
        self.assertEqual(design_matrix(x, "linear").shape, (12, 3))
        self.assertEqual(design_matrix(x, "affine").shape, (12, 4))
        self.assertEqual(design_matrix(x, "polynomial").shape, (12, 10))

    def test_recover_known_affine_transform(self):
        # 用已知仿射变换造数据，拟合后应近乎完全还原
        rng = np.random.default_rng(3)
        true_m = np.array([[1.1, 0.05, -0.03],
                           [-0.04, 0.95, 0.06],
                           [0.02, -0.02, 1.05]])
        true_t = np.array([0.02, -0.01, 0.015])
        measured = rng.random((16, 3))
        reference = measured @ true_m.T + true_t
        model = fit_model(measured, reference,
                          [f"p{i}" for i in range(16)], "affine")
        np.testing.assert_allclose(model.apply(measured), reference, atol=1e-10)
        self.assertLess(model.train_rms, 1e-9)

    def test_insufficient_samples_stops(self):
        x = np.random.default_rng(0).random((2, 3))
        y = np.random.default_rng(1).random((2, 3))
        with self.assertRaises(InsufficientSamplesError):
            fit_model(x, y, ["a", "b"], "affine")
        with self.assertRaises(InsufficientSamplesError):
            fit_model(x[:1], y[:1], ["a"], "polynomial")

    def test_ill_conditioned_design_stops(self):
        # 所有实测色几乎相同 -> 设计矩阵病态
        measured = np.full((10, 3), 0.5) + \
            np.random.default_rng(0).normal(0, 1e-12, (10, 3))
        reference = np.random.default_rng(1).random((10, 3))
        with self.assertRaises(InsufficientSamplesError):
            fit_model(measured, reference,
                      [f"p{i}" for i in range(10)], "affine")

    def test_model_min_patch_constraints(self):
        self.assertEqual(MODEL_SPECS["linear"]["min_patches"], 3)
        self.assertEqual(MODEL_SPECS["affine"]["min_patches"], 4)
        self.assertEqual(MODEL_SPECS["polynomial"]["min_patches"], 11)


class TestCalibrationFlow(SynthFixture):
    def test_full_calibration_recovers_reference(self):
        result = run_calibration(
            self.paths["exposure_shot"], self.paths["chart"],
            self.paths["references"], model="affine",
            held_out_ids=["06", "18", "22"],
        )
        self.assertFalse(result.stopped)
        # 参与拟合块与保留块残差都应收敛到噪声水平
        self.assertLess(result.model.train_rms, 0.01)
        held = [result.per_patch_rmse[i] for i in ("06", "18", "22")]
        self.assertLess(np.mean(held), 0.01)
        # 过曝/高光块被排除且未参与拟合
        self.assertNotIn("19", result.model.patch_ids)
        self.assertNotIn("13", result.model.patch_ids)
        # 保留块也不在拟合列表
        for hid in ("06", "18", "22"):
            self.assertNotIn(hid, result.model.patch_ids)

    def test_parameter_file_roundtrip(self):
        result = run_calibration(
            self.paths["exposure_shot"], self.paths["chart"],
            self.paths["references"], model="affine")
        p = self.tmp / "params" / "m.ccp.json"
        save_parameters(p, result,
                        image_path=self.paths["exposure_shot"],
                        chart_path=self.paths["chart"],
                        reference_path=self.paths["references"],
                        qc_config=QCConfig(), held_out_ids=[])
        model, payload = load_parameters(p)
        self.assertEqual(payload["schema_version"], 1)
        np.testing.assert_allclose(model.coef, result.model.coef)
        self.assertEqual(model.patch_ids, result.model.patch_ids)
        self.assertTrue(payload["excluded_patches"])  # 剔除块有记录

    def test_check_does_not_refit_and_reports_error_change(self):
        result = run_calibration(
            self.paths["exposure_shot"], self.paths["chart"],
            self.paths["references"], model="affine")
        p = self.tmp / "params" / "m2.ccp.json"
        save_parameters(p, result,
                        image_path=self.paths["exposure_shot"],
                        chart_path=self.paths["chart"],
                        reference_path=self.paths["references"],
                        qc_config=QCConfig(), held_out_ids=[])
        model, _ = load_parameters(p)
        check = run_check(self.paths["second_batch"],
                          self.paths["chart"], self.paths["references"], model)
        # check 不产生新模型对象（复用传入的）
        self.assertIs(check.model, model)
        # 第二批曝光不同，残差应明显大于标定残差
        self.assertGreater(
            np.mean(list(check.per_patch_rmse.values())),
            result.model.train_rms * 5)

    def test_stop_when_too_many_patches_bad(self):
        # 放宽到几乎所有色块都会被判不均匀/过曝的严苛阈值
        cfg = QCConfig(std_max=0.0001, clip_high_fraction=0.0,
                       highlight_fraction=0.0, opaque_fraction_min=1.01)
        result = run_calibration(
            self.paths["exposure_shot"], self.paths["chart"],
            self.paths["references"], model="affine", qc_config=cfg)
        self.assertTrue(result.stopped)
        self.assertIsNotNone(result.stop_reason)
        self.assertIsNone(result.model)


class TestApplyOutputs(SynthFixture):
    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.result = run_calibration(
            cls.paths["exposure_shot"], cls.paths["chart"],
            cls.paths["references"], model="affine")
        cls.model = cls.result.model

    def test_process_image_outputs_and_gamut(self):
        out = self.tmp / "apply"
        outputs = process_image(
            self.paths["exposure_shot"], out, self.model,
            self.result, self.refs, make_comparison=True)
        for key in ("corrected", "gamut_map", "residuals", "comparison"):
            self.assertTrue(Path(outputs[key]).exists())
        # 校正图尺寸/模式与原图一致
        src = load_png(self.paths["exposure_shot"])
        dst = load_png(outputs["corrected"])
        self.assertEqual(dst.size, src.size)
        self.assertEqual(dst.bits, src.bits)
        # 对比样片是横向拼接，宽度约为原图两倍
        cmp_img = load_png(outputs["comparison"])
        self.assertGreater(cmp_img.size[0], src.size[0] * 1.9)
        # 越界图与原图同尺寸
        gam = load_png(outputs["gamut_map"])
        self.assertEqual(gam.size, src.size)
        # 残差报告结构
        report = json.loads(Path(outputs["residuals"]).read_text("utf-8"))
        self.assertIn("patches", report)
        self.assertIn("gamut", report)
        self.assertTrue(all(
            "rmse" in row and "channel_error" in row
            for row in report["patches"]))
        # 越界统计自洽
        stats = outputs["gamut_stats"]
        self.assertGreaterEqual(stats["n_out_of_gamut"], 0)
        self.assertAlmostEqual(
            stats["fraction"],
            stats["n_out_of_gamut"] / max(stats["n_total"], 1))

    def test_gamut_map_flags_extreme_pixels(self):
        # 构造必然越界的校正：强增益 + 偏置
        bad = CalibrationModel(
            model="affine",
            coef=np.array([
                [3.0, 0.0, 0.0],
                [0.0, 3.0, 0.0],
                [0.0, 0.0, 3.0],
                [0.5, 0.5, 0.5],
            ]),
            patch_ids=["x"], condition_number=1.0, train_rms=0.0)
        img = load_png(self.paths["exposure_shot"])
        corrected, mask = correct_image(img, bad)
        self.assertTrue(mask.any())
        stats = gamut_statistics(corrected, img.alpha)
        self.assertGreater(stats.n_above, 0)
        self.assertGreater(stats.max_excess, 0.4)

    def test_alpha_untouched_by_correction(self):
        img = load_png(self.paths["reference_shot_rgba"])
        corrected, _ = correct_image(img, self.model)
        out = self.tmp / "apply" / "rgba_corr.png"
        save_png(out, corrected, img.alpha, bits=8, mode_original="RGBA")
        back = load_png(out)
        np.testing.assert_array_equal(
            np.round(img.alpha * 255), np.round(back.alpha * 255))


class TestSyntheticValidation(SynthFixture):
    """需求 5：合成照片验证曝光变化、局部高光、保留块效果。"""

    def test_design_documents_defects(self):
        design = json.loads(
            (Path(self.paths["dir"]) / "synth_design.json").read_text("utf-8"))
        self.assertIn("19", design["overexposed_patches"])
        self.assertIn("13", design["highlight_patches"])
        self.assertGreater(design["exposure"], 1.0)

    def test_second_batch_is_distinct_exposure(self):
        a = load_png(self.paths["exposure_shot"]).rgb
        b = load_png(self.paths["second_batch"]).rgb
        # 两批图确实不同
        self.assertGreater(np.abs(a - b).mean(), 0.01)

    def test_held_out_patches_not_used_but_scored(self):
        held = ["06", "12", "18", "22"]
        result = run_calibration(
            self.paths["exposure_shot"], self.paths["chart"],
            self.paths["references"], model="affine", held_out_ids=held)
        report_ids = set(result.per_patch_rmse)
        # 12 在合成图中过曝被剔除，其余保留块必须有独立残差
        for hid in ("06", "18", "22"):
            self.assertIn(hid, report_ids)
            self.assertNotIn(hid, result.model.patch_ids)


if __name__ == "__main__":
    unittest.main(verbosity=2)
