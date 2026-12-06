"""psf_deblur 核心测试: 校验、坐标约定、边界防环绕、复原位置、位深往返、ROI 端到端。

运行: .venv/bin/python -m unittest discover -s tests -v
(或 python -m pytest tests, 若安装了 pytest)
"""
from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest

import numpy as np
from PIL import Image

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from psf_deblur.config import ConfigError, resolve_config
from psf_deblur.conv import blur_image
from psf_deblur.deconv import deconvolve_multi
from psf_deblur.imgio import read_gray, write_gray_png, to_float01
from psf_deblur.metrics import line_position, clip_stats
from psf_deblur.psf import PSFError, validate_and_normalize_psf
from psf_deblur import samplegen


def asymmetric_psf(ph=9, pw=31, oy=4, ox=6, left_energy=0.5):
    """构造带非中心原点、左右不对称的核(未归一)。"""
    yy = np.arange(ph) - oy
    jy = np.exp(-(yy ** 2) / (2 * 1.6 ** 2))
    xx = np.arange(pw) - ox
    tx = np.zeros(pw)
    for j, d in enumerate(xx):
        if d < 0:
            tx[j] = left_energy * np.exp(d / 2.2)
        else:
            tx[j] = np.exp(-d / 6.0)
    return np.outer(jy, tx)


class TestPSFValidation(unittest.TestCase):
    def test_normalize_to_unit_sum(self):
        p = np.random.default_rng(0).random((7, 11)) * 10
        pn, diag = validate_and_normalize_psf(p, (3, 5), "sum")
        self.assertAlmostEqual(pn.sum(), 1.0, places=12)
        self.assertEqual(diag["origin"], [3, 5])
        self.assertAlmostEqual(diag["norm_sum"], 1.0, places=12)

    def test_l2_normalization(self):
        p = np.ones((3, 3))
        pn, _ = validate_and_normalize_psf(p, (1, 1), "l2")
        self.assertAlmostEqual(float(np.sqrt((pn ** 2).sum())), 1.0, places=12)

    def test_empty_and_zero_energy(self):
        with self.assertRaises(PSFError) as cm:
            validate_and_normalize_psf(np.zeros((5, 5)), (2, 2))
        self.assertIn("零能量", str(cm.exception))
        with self.assertRaises(PSFError) as cm:
            validate_and_normalize_psf(np.zeros((0, 5)), (0, 0))
        self.assertIn("空核", str(cm.exception))

    def test_negative_values_flagged(self):
        p = np.ones((5, 5))
        p[2, 2] = -0.3
        with self.assertRaises(PSFError) as cm:
            validate_and_normalize_psf(p, (2, 2))
        msg = str(cm.exception)
        self.assertIn("负值", msg)
        self.assertIn("-0.3", msg)

    def test_origin_out_of_range(self):
        p = np.ones((9, 35))
        for bad in [(9, 10), (4, 35), (-1, 10)]:
            with self.assertRaises(PSFError) as cm:
                validate_and_normalize_psf(p, bad)
            self.assertIn("超出核可用范围", str(cm.exception))


class TestConventionAndBoundary(unittest.TestCase):
    def test_delta_places_psf_at_anchor(self):
        """点源经过模糊后, 应在 (点位置 + 偏移) 处得到 P[锚点+偏移]。"""
        H = W = 80
        img = np.zeros((H, W))
        y0, x0 = 30, 30
        img[y0, x0] = 1.0
        p = np.arange(7 * 11, dtype=float).reshape(7, 11) + 1.0  # 非负、取值独特
        oy, ox = 3, 4
        out = blur_image(img, p, (oy, ox), boundary="zero", pad=25)
        # 锚点自身
        self.assertAlmostEqual(out[y0, x0], p[oy, ox], places=8)
        # 若干偏移点
        for dy, dx in [(0, 1), (2, 3), (-1, -2), (3, 5), (-3, 6)]:
            iy, ix = y0 + dy, x0 + dx
            py, px = oy + dy, ox + dx
            if 0 <= iy < H and 0 <= ix < W and 0 <= py < 7 and 0 <= px < 11:
                self.assertAlmostEqual(out[iy, ix], p[py, px], places=8,
                                       msg=f"offset {(dy,dx)}")
        # 远离核支撑的位置应为 0
        self.assertAlmostEqual(out[5, 5], 0.0, places=10)

    def test_left_bright_does_not_wrap_to_right_with_extension(self):
        H = W = 48
        img = np.zeros((H, W))
        img[:, 2] = 1.0  # 左边一条全高亮物
        p = asymmetric_psf()  # 9x31, origin (4,6), 左侧有能量
        for mode in ("mirror", "edge", "zero"):
            out = blur_image(img, p, (4, 6), boundary=mode, pad=20)
            self.assertEqual(out.shape, (H, W))
            # 核右向支撑最多到 x=2+(30-6)=26; 右缘 40 列以后必须没有能量
            right_energy = float(out[:, 40:].max())
            self.assertLess(right_energy, 1e-9,
                            msg=f"{mode}: 左侧亮物能量跑到右缘 max={right_energy}")
        # wrap 循环边界: 负偏移部分被卷绕到右缘 —— 作为反例必须能观察到
        wrap = blur_image(img, p, (4, 6), boundary="wrap")
        wrap_right = float(wrap[:, 44:].max())
        mirror = blur_image(img, p, (4, 6), boundary="mirror", pad=20)
        mirror_right = float(mirror[:, 44:].max())
        self.assertGreater(wrap_right, 1e-4)
        self.assertLess(mirror_right, 1e-9)
        self.assertGreater(wrap_right, 1000 * max(mirror_right, 1e-12))


class TestDeconvolutionPosition(unittest.TestCase):
    def test_correct_origin_recovers_line_position(self):
        H, W = 96, 160
        truth = np.full((H, W), 0.5)
        truth[25:70, 30:32] = 0.95  # 竖线占列 30,31 -> 质心 30.5
        p = asymmetric_psf(ph=7, pw=21, oy=3, ox=4)
        pn = p / p.sum()
        obs = blur_image(truth, pn, (3, 4), boundary="zero", pad=30)
        results = deconvolve_multi(obs, pn, (3, 4), [1e-3], ["x"], boundary="mirror")[0]
        pos = line_position(results.x, "x", (25, 70), (20, 45), "bright", 7)
        self.assertLess(abs(pos["center"] - 30.5), 1.5, f"correct origin centroid={pos['center']}")
        self.assertLessEqual(pos["fwhm_px"], 4.0)

        # 错误原点(把锚点放到拖尾中部)应产生明显不同的位置/展宽
        p_wrong, _ = validate_and_normalize_psf(p, (3, 12), "sum")
        wrong = deconvolve_multi(obs, p_wrong, (3, 12), [1e-3], ["x"], boundary="mirror")[0]
        pos_w = line_position(wrong.x, "x", (25, 70), (20, 45), "bright", 7)
        self.assertGreater(abs(pos_w["center"] - pos["center"]), 1.0)

    def test_results_shape_and_finite(self):
        img = np.random.default_rng(1).random((40, 50)) * 0.3 + 0.4
        p = asymmetric_psf(5, 13, 2, 3)
        pn = p / p.sum()
        res = deconvolve_multi(img, pn, (2, 3), [1e-3, 1e-2], ["a", "b"])
        self.assertEqual(len(res), 2)
        for r in res:
            self.assertEqual(r.x.shape, img.shape)
            self.assertEqual(r.yhat.shape, img.shape)
            self.assertEqual(r.resid.shape, img.shape)
            self.assertTrue(np.isfinite(r.x).all())


class TestIOBitDepth(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="psf_test_")

    def test_16bit_roundtrip(self):
        a = np.array([[0.0, 0.25, 0.5, 0.75, 1.0],
                      [0.1, 0.3, 0.6, 0.9, 0.4]], dtype=np.float64)
        path = os.path.join(self.tmp, "x16.png")
        write_gray_png(path, a, 16)
        arr, bit, meta = read_gray(path)
        self.assertEqual(bit, 16)
        self.assertEqual(arr.dtype, np.uint16)
        self.assertEqual(arr.shape, a.shape)
        back = to_float01(arr, 16)
        self.assertTrue(np.allclose(back, a, atol=1.6e-5))

    def test_8bit_roundtrip(self):
        a = np.linspace(0, 1, 16).reshape(4, 4)
        path = os.path.join(self.tmp, "x8.png")
        write_gray_png(path, a, 8)
        arr, bit, _ = read_gray(path)
        self.assertEqual(bit, 8)
        self.assertEqual(arr.dtype, np.uint8)
        back = to_float01(arr, 8)
        self.assertTrue(np.allclose(back, a, atol=1.0 / 255))


class TestConfigValidation(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="psf_cfg_")

    def test_missing_fields_collected(self):
        with self.assertRaises(ConfigError) as cm:
            resolve_config({"name": "bad", "strengths": [1e-3]}, self.tmp)
        msg = str(cm.exception)
        self.assertIn("image", msg)
        self.assertIn("psf", msg)
        self.assertIn("origin", msg)

    def test_bad_strengths_and_boundary(self):
        img = os.path.join(self.tmp, "i.png")
        psf = os.path.join(self.tmp, "p.png")
        Image.fromarray(np.zeros((8, 8), np.uint8), "L").save(img)
        Image.fromarray(np.zeros((5, 5), np.uint8), "L").save(psf)
        cfg = {
            "image": img, "psf": psf, "origin": [0, 0],
            "strengths": [0, -1], "boundary": "nope",
            "roi": [1, 1, 0, 5],
        }
        with self.assertRaises(ConfigError) as cm:
            resolve_config(cfg, self.tmp)
        errs = "\n".join(cm.exception.errors)
        self.assertIn("strengths[0]", errs)
        self.assertIn("boundary", errs)
        self.assertIn("roi", errs)


class TestEndToEndROI(unittest.TestCase):
    def test_generate_and_run_roi_pipeline(self):
        from psf_deblur.pipeline import run_pipeline
        sample_dir = tempfile.mkdtemp(prefix="psf_sample_")
        man = samplegen.generate(sample_dir, seed=7)
        out_dir = os.path.join(sample_dir, "out_roi")
        cfg_dict = {
            "name": "e2e_roi",
            "image": os.path.join(sample_dir, "observed_16.png"),
            "psf": os.path.join(sample_dir, "psf_16.png"),
            "truth": os.path.join(sample_dir, "truth_16.png"),
            "origin": man["psf"]["origin_oy_ox"],
            "strengths": [3e-3, 1e-2],
            "labels": ["weak", "mid"],
            "boundary": "mirror",
            "roi": [120, 0, 380, 250],
            "roi_halo": 40,
            "position_checks": [{
                "name": "tick", "axis": "x", "band": [150, 330],
                "search": [4, 24], "centroid_halfwidth": 7,
                "expected": man["elements"]["near_edge_tick"]["expected_center_x"],
            }],
            "output_dir": out_dir,
        }
        cfg = resolve_config(cfg_dict, sample_dir)
        summary = run_pipeline(cfg)
        # 产物齐全
        for name in ("comparison.png", "diagnostics.png", "boundary_map.png",
                     "report.md", "stats.json", "psf_preview.png"):
            self.assertTrue(os.path.isfile(os.path.join(out_dir, name)), name)
        for r in summary["strengths"]:
            self.assertTrue(os.path.isfile(os.path.join(out_dir, r["files"]["restored_png"])))
            self.assertTrue(os.path.isfile(os.path.join(out_dir, r["files"]["error_map"])))
            # 输出保持原尺寸与 16 位
            arr, bit, _ = read_gray(os.path.join(out_dir, r["files"]["restored_png"]))
            self.assertEqual(bit, 16)
            self.assertEqual(arr.shape, (480, 640))
            self.assertIn("clipped_total_pixels", r["clip"])
            pc = r["position_checks"][0]
            self.assertLess(pc["restored_position_error_px"], 2.0)
        # ROI 外像素应保持原始观测(拼接)
        restored = np.load(os.path.join(out_dir, "restored_level1.npy"))
        obs = to_float01(read_gray(cfg_dict["image"])[0], 16)
        self.assertTrue(np.allclose(restored[0:120, :], obs[0:120, :]))
        self.assertTrue(np.allclose(restored[380:480, :], obs[380:480, :]))
        # 报告含裁剪与边界章节
        with open(os.path.join(out_dir, "report.md"), encoding="utf-8") as f:
            report = f.read()
        self.assertIn("超范围亮度裁剪", report)
        self.assertIn("边界", report)


if __name__ == "__main__":
    unittest.main(verbosity=2)
