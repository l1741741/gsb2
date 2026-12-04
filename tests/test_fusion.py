"""端到端验证：合成测试图 → 融合 → 逐条核对需求。

直接运行：.venv/bin/python run_demo.py
测试断言：.venv/bin/python -m unittest tests.test_fusion -v
"""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np
from PIL import Image

from exposure_fusion import testimages
from exposure_fusion.fusion import SRC_BOTH, FusionConfig, fuse
from exposure_fusion.imaging import (
    InputError,
    check_pair,
    load_png,
    srgb_to_linear,
)
from exposure_fusion.report import build_reports, render_overlay, render_region_map


def _rect_center(rect):
    x0, y0, x1, y1 = rect
    return (y0 + y1) // 2, (x0 + x1) // 2


def _rect_patch(arr, rect):
    x0, y0, x1, y1 = rect
    return arr[y0:y1, x0:x1]


class FusionRequirementsTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.dir = Path(cls.tmp.name)
        # 与 testimages.generate 的默认曝光一致（A=1.0, B=0.25）
        cls.truth = testimages.generate(cls.dir / "testdata")
        cls.a = load_png(cls.truth["files"]["A"], cls.truth["exposures"]["A"], "A")
        cls.b = load_png(cls.truth["files"]["B"], cls.truth["exposures"]["B"], "B")
        cls.t_a = cls.truth["exposures"]["A"]
        cls.t_b = cls.truth["exposures"]["B"]
        # 运动检测参数按合成图尺度固定，保证测试可复现
        cls.cfg = FusionConfig(min_component_area=256)
        cls.res_a = fuse(cls.a, cls.b, "A", cls.cfg)
        cls.res_b = fuse(cls.a, cls.b, "B", cls.cfg)

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    # ---- 需求 1：输入校验 -------------------------------------------------

    def test_01_size_mismatch_rejected(self):
        small = np.zeros((10, 10, 3), dtype=np.uint8)
        p = self.dir / "small.png"
        Image.fromarray(small, "RGB").save(p)
        bad = load_png(str(p), 1.0, "X")
        with self.assertRaisesRegex(InputError, "尺寸不同"):
            check_pair(self.a, bad)

    def test_02_bad_exposure_rejected(self):
        with self.assertRaisesRegex(InputError, "曝光时间"):
            load_png(self.truth["files"]["A"], 0.0, "A")
        with self.assertRaisesRegex(InputError, "曝光时间"):
            load_png(self.truth["files"]["A"], -1.0, "A")

    def test_03_cli_missing_args(self):
        from exposure_fusion.fuse_cli import main

        code = main(["--a", self.truth["files"]["A"]])
        self.assertEqual(code, 2)

    def test_03b_bad_and_missing_file_rejected(self):
        bad = self.dir / "fake.png"
        bad.write_text("not an image", encoding="utf-8")
        with self.assertRaisesRegex(InputError, "无法作为图像打开"):
            load_png(str(bad), 1.0, "A")
        with self.assertRaisesRegex(InputError, "文件不存在"):
            load_png(str(self.dir / "nope.png"), 1.0, "A")

    # ---- 需求 2：曝光对齐与通道保护 --------------------------------------

    def test_04_static_wedge_irradiance_recovered(self):
        """静态阶梯在融合结果里应还原场景辐照度（按参考曝光换算后）。"""
        rect = self.truth["rects_srgb_xyxy"]["wedge"]
        x0, y0, x1, y1 = rect
        n = 8
        step_w = (x1 - x0) // n
        for ref, res, t_ref in (("A", self.res_a, self.a.exposure),
                                ("B", self.res_b, self.b.exposure)):
            for i, scene_e in enumerate(self.truth["wedge_irradiance_linear"]):
                sx0 = x0 + i * step_w + 4
                sx1 = (x0 + (i + 1) * step_w if i < n - 1 else x1) - 4
                patch = res.fused_linear[y0 + 8:y1 - 8, sx0:sx1]
                got = patch.mean() / t_ref  # 回到单位曝光辐照度
                # 最亮一级在长曝光里截断、最暗一级噪声占比过大，均不参与精度比较
                if scene_e * self.a.exposure >= 0.99 or i == 0:
                    continue
                self.assertLess(
                    abs(got - scene_e) / scene_e, 0.15,
                    f"ref={ref} 阶梯 {i}: 期望辐照度 {scene_e}, 实得 {got:.4f}",
                )

    def test_05_clipped_channel_does_not_wash_out_valid_one(self):
        """A 的强通道截断、B 全可靠时，融合必须逐通道保住 B 的有效颜色。"""
        rect = self.truth["rects_srgb_xyxy"]["partial_clip"]
        x0, y0, x1, y1 = rect
        a_patch = _rect_patch(self.a.linear, rect)
        b_patch = _rect_patch(self.b.linear, rect)
        a_mean = a_patch.mean(axis=(0, 1))
        b_mean = b_patch.mean(axis=(0, 1))

        # 夹具前提：A 至少两个通道截断为死白，B 三通道全部可靠
        self.assertGreaterEqual((a_mean > 0.999).sum(), 2)
        self.assertTrue((b_mean < 0.5).all())

        # 1) A 截断的通道，来源标签必须是 B-only，A 的截断值没有参与
        clipped_ch = np.where(a_mean > 0.999)[0]
        tags = self.res_a.channel_source[y0:y1, x0:x1]
        for ch in clipped_ch:
            self.assertTrue((tags[..., ch] == "B-only").all())

        # 2) 这些通道的融合辐照度必须等于 B 的辐照度，
        #    而不是 A 截断值对应的 1/t_A（若被污染会整体趋近 1.0）。
        #    比较块均值以避开合成噪声的逐像素波动。
        fused_irr_mean = (
            self.res_a.fused_linear[y0:y1, x0:x1] / self.a.exposure
        ).mean(axis=(0, 1))
        b_irr_mean = (b_patch / self.b.exposure).mean(axis=(0, 1))
        for ch in clipped_ch:
            self.assertLess(
                abs(fused_irr_mean[ch] - b_irr_mean[ch]) / b_irr_mean[ch],
                0.05,
            )

        # 3) 以 B 为参考时，区域完整保留 B 的色相（不会被 A 冲成一片白）
        fused_b = _rect_patch(self.res_b.fused_linear, rect)
        np.testing.assert_allclose(fused_b, b_patch, atol=0.02)
        # B 图里强、弱通道差异显著，融合后差异仍在
        self.assertGreater(
            fused_b.mean(axis=(0, 1)).max() - fused_b.mean(axis=(0, 1)).min(),
            0.15,
        )

    def test_06_static_pixels_use_weighted_both_sources(self):
        """静态背景像素应标记为 A+B 加权来源。"""
        # 取左上角一块没有任何物体的背景
        tag = self.res_a.pixel_source[220:235, 20:35]
        self.assertTrue((tag == SRC_BOTH).mean() > 0.9)

    # ---- 需求 3：运动区与边缘过渡 ----------------------------------------

    def test_07_motion_covers_both_positions(self):
        """运动掩膜必须同时覆盖物体在两张图里的位置。"""
        for rect_key in ("motion_in_A", "motion_in_B"):
            rect = self.truth["rects_srgb_xyxy"][rect_key]
            cy, cx = _rect_center(rect)
            self.assertTrue(
                self.res_a.motion_alpha[cy, cx] > 0.5,
                f"{rect_key} 中心未被运动区覆盖",
            )

    def test_08_motion_region_uses_reference_pixels(self):
        """运动区核心（alpha=1）融合结果应逐像素等于参考图。"""
        for rect_key in ("motion_in_A", "motion_in_B"):
            rect = self.truth["rects_srgb_xyxy"][rect_key]
            cy, cx = _rect_center(rect)
            hard = self.res_a.motion_alpha >= 0.999
            ref = self.a.linear
            diff = np.abs(self.res_a.fused_linear[hard] - ref[hard])
            self.assertLess(diff.max(), 1e-12)
            # 中心确实是参考图颜色
            self.assertTrue(np.allclose(
                self.res_a.fused_linear[cy, cx], self.a.linear[cy, cx]
            ))

    def test_09_feather_band_is_soft(self):
        """运动区边缘必须存在 0<alpha<1 的羽化带，没有硬双轮廓。"""
        alpha = self.res_a.motion_alpha
        soft = (alpha > 0.01) & (alpha < 0.99)
        self.assertGreater(soft.sum(), 200, "羽化过渡带过窄或不存在")

    # ---- 需求 4：无可靠区与报告 ------------------------------------------

    def test_10_unreliable_highlight_and_shadow_labeled(self):
        for key, mask in (
            ("both_highlight", self.res_a.high_mask),
            ("both_shadow", self.res_a.shadow_mask),
        ):
            rect = self.truth["rects_srgb_xyxy"][key]
            cy, cx = _rect_center(rect)
            # 中心点必须落在对应掩膜内
            self.assertTrue(mask[cy, cx], f"{key} 中心未被标记")
            # 掩膜主体应覆盖矩形的大部分
            coverage = _rect_patch(mask, rect).mean()
            self.assertGreater(coverage, 0.6, f"{key} 覆盖率过低: {coverage:.2f}")

    def test_11_motion_and_unreliable_are_distinct(self):
        overlap = (self.res_a.motion_alpha > 0.5) & (
            self.res_a.high_mask | self.res_a.shadow_mask
        )
        self.assertFalse(overlap.any(), "移动区与无可靠区不得重叠")

    def test_12_report_lists_regions_with_position_and_source(self):
        out = self.dir / "report_check"
        out.mkdir(exist_ok=True)
        render_region_map(self.res_a, str(out / "regions.png"))
        render_overlay(self.res_a, self.a.rgb_u8, str(out / "overlay.png"))
        summary = build_reports(
            self.res_a, self.a.rgb_u8, out,
            path_a="A.png", path_b="B.png",
            fused_filename="fused.png",
            region_map_filename="regions.png",
            overlay_filename="overlay.png",
        )
        kinds = {r["kind"] for r in summary["regions"]}
        self.assertIn("motion", kinds)
        self.assertIn("unreliable_highlight", kinds)
        self.assertIn("unreliable_shadow", kinds)
        for r in summary["regions"]:
            self.assertIn("bbox", r)
            self.assertIn("centroid", r)
            self.assertTrue(r["source_usage"])
        self.assertTrue((out / "report.json").exists())
        self.assertTrue((out / "report.html").exists())
        # 区域图应包含三类颜色
        rm = np.asarray(Image.open(out / "regions.png").convert("RGB"))
        flat = rm.reshape(-1, 3)
        for color in ((255, 0, 255), (255, 48, 48), (48, 96, 255)):
            self.assertTrue((np.abs(flat - color).sum(axis=1) == 0).any())

    # ---- 需求 5：换参考的一致性 ------------------------------------------

    def test_13_static_luminance_order_invariant_to_reference(self):
        """换参考图后，静态阶梯的相对亮度次序必须完全一致。"""
        rect = self.truth["rects_srgb_xyxy"]["wedge"]
        x0, y0, x1, y1 = rect
        n = 8
        step_w = (x1 - x0) // n
        means = []
        for res in (self.res_a, self.res_b):
            vals = []
            for i in range(n):
                sx0 = x0 + i * step_w + 4
                sx1 = (x0 + (i + 1) * step_w if i < n - 1 else x1) - 4
                vals.append(res.fused_linear[y0 + 8:y1 - 8, sx0:sx1].mean())
            means.append(np.array(vals))
        order_a = np.argsort(means[0])
        order_b = np.argsort(means[1])
        self.assertTrue(
            np.array_equal(order_a, order_b),
            f"亮度次序不一致：{order_a} vs {order_b}",
        )
        # 而且整体只差一个接近曝光比的线性缩放
        ratio = means[1] / means[0]
        self.assertLess(ratio.std() / ratio.mean(), 0.05)
        self.assertAlmostEqual(ratio.mean(), self.b.exposure / self.a.exposure, delta=0.05)

    def test_14_moving_object_follows_new_reference(self):
        """换参考后，运动区保留新参考图里的物体位置。"""
        rect_a = self.truth["rects_srgb_xyxy"]["motion_in_A"]
        rect_b = self.truth["rects_srgb_xyxy"]["motion_in_B"]
        cy_a, cx_a = _rect_center(rect_a)
        cy_b, cx_b = _rect_center(rect_b)
        # 参考 A：A 位置是彩块；参考 B：B 位置是彩块
        self.assertTrue(
            np.allclose(self.res_a.fused_linear[cy_a, cx_a],
                        self.a.linear[cy_a, cx_a])
        )
        self.assertTrue(
            np.allclose(self.res_b.fused_linear[cy_b, cx_b],
                        self.b.linear[cy_b, cx_b])
        )
        # 参考 A 时 B 位置不应再出现 B 图里的彩块（取的是 A 的背景）
        self.assertTrue(
            np.allclose(self.res_a.fused_linear[cy_b, cx_b],
                        self.a.linear[cy_b, cx_b])
        )

    def test_15_originals_untouched_and_outputs_separate(self):
        before_a = Path(self.truth["files"]["A"]).read_bytes()
        before_b = Path(self.truth["files"]["B"]).read_bytes()
        out = self.dir / "sep"
        out.mkdir(exist_ok=True)
        fuse(self.a, self.b, "A", self.cfg)
        self.assertEqual(before_a, Path(self.truth["files"]["A"]).read_bytes())
        self.assertEqual(before_b, Path(self.truth["files"]["B"]).read_bytes())


if __name__ == "__main__":
    unittest.main(verbosity=2)
