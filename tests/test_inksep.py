"""inksep 端到端与单元测试。

用可复现样张 (inksep.sample) 驱动整条管线, 重点核验需求第 5 条:
  - 红蓝交叉处两路强度同时保留
  - 灰黑擦痕 / 反光过曝进存疑图, 且不会被分到只有一种墨
  - 调整存疑门槛后, 报告统计与图中像素严格一致
"""

from __future__ import annotations

import json
import os
import tempfile
import unittest

import numpy as np
from PIL import Image

from inksep import (
    LABEL_BLUE,
    LABEL_BOTH,
    LABEL_RED,
    LABEL_SUSPECT,
    SUSPECT_BLACK,
    SUSPECT_OVEREXPOSED,
    SUSPECT_RESIDUAL,
)
from inksep.boxes import BoxError, parse_box, validate_box
from inksep.reference import reference_quality
from inksep.sample import build_sample, default_boxes, write_sample
from inksep.cli import main as cli_main


def _run_pipeline(out_dir: str, extra_args=None):
    """用默认样张跑一遍 separate, 返回 (report, json 路径, 输出目录)。"""
    args = ["sample", "--out-dir", out_dir]
    cli_main(args)
    png = os.path.join(out_dir, "sample.png")
    boxes_json = os.path.join(out_dir, "sample_boxes.json")
    sep_out = os.path.join(out_dir, "sep")
    sep_args = [
        "separate", png, "--out-dir", sep_out, "--boxes-json", boxes_json,
    ]
    if extra_args:
        sep_args.extend(extra_args)
    cli_main(sep_args)
    with open(os.path.join(sep_out, "report.json"), encoding="utf-8") as fh:
        report = json.load(fh)
    with open(boxes_json, encoding="utf-8") as fh:
        sample_json = json.load(fh)
    return report, sample_json, sep_out


def _load_gray(path):
    return np.asarray(Image.open(path).convert("L"), dtype=np.uint8)


def _load_labels(path):
    """labels.png 是彩色分类图, 解码回 LABEL_* 整数索引。"""
    from inksep import LABEL_COLORS

    rgb = np.asarray(Image.open(path).convert("RGB"), dtype=np.uint8)
    out = np.zeros(rgb.shape[:2], dtype=np.uint8)
    for label, color in LABEL_COLORS.items():
        out[(rgb == np.array(color, dtype=np.uint8)).all(axis=2)] = label
    return out


class SampleGeometryTest(unittest.TestCase):
    def test_sample_is_deterministic(self):
        a, _ = build_sample(seed=7)
        b, _ = build_sample(seed=7)
        np.testing.assert_array_equal(a, b)
        c, _ = build_sample(seed=8)
        self.assertFalse(np.array_equal(a, c))

    def test_sample_contains_dark_corners_and_features(self):
        rgb, features = build_sample()
        h, w = rgb.shape[:2]
        # 暗角: 四角平均亮度明显低于中心纸面
        corner = np.concatenate([
            rgb[:20, :20].reshape(-1, 3),
            rgb[:20, -20:].reshape(-1, 3),
            rgb[-20:, :20].reshape(-1, 3),
            rgb[-20:, -20:].reshape(-1, 3),
        ]).mean()
        center = rgb[60:90, 300:330].mean()
        self.assertLess(corner, center - 0.08)
        # 灰黑擦痕确实被压暗
        sx, sy = features["smudge"]["center"]
        self.assertLess(rgb[sy, sx].mean(), 0.35)
        # 反光点比周围纸亮
        gx, gy = features["glare"]["center"]
        self.assertGreater(rgb[gy, gx].mean(), rgb[40, 40].mean())


class BoxValidationTest(unittest.TestCase):
    def test_parse_and_validate(self):
        self.assertEqual(parse_box("1, 2, 3 ,4"), (1, 2, 3, 4))
        with self.assertRaises(BoxError):
            parse_box("1,2,3")
        with self.assertRaises(BoxError):
            validate_box((0, 0, 10, 10), 9, 9, "测试")
        with self.assertRaises(BoxError):
            validate_box((5, 5, 5, 8), 20, 20, "测试")


class PipelineTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = self._tmp.name
        self.report, self.sample_json, self.out = _run_pipeline(self.tmp)

    def tearDown(self):
        self._tmp.cleanup()

    def test_outputs_match_original_geometry(self):
        w, h = self.report["image_size"]
        sample = np.asarray(Image.open(os.path.join(self.tmp, "sample.png")))
        self.assertEqual(sample.shape, (h, w, 3))
        for name in ("red_strength.png", "blue_strength.png", "red_mask.png",
                     "blue_mask.png", "both.png", "suspect.png",
                     "labels.png", "proof.png"):
            img = Image.open(os.path.join(self.out, name))
            self.assertEqual((img.width, img.height), (w, h), name)

    def test_crossing_keeps_both_channels(self):
        """需求 5: 给定交叉坐标上, 红蓝两路都留下。"""
        x, y = self.sample_json["features"]["crossing"]
        sr = _load_gray(os.path.join(self.out, "red_strength.png"))
        sb = _load_gray(os.path.join(self.out, "blue_strength.png"))
        self.assertGreater(int(sr[y, x]), 120, "交叉处红路强度丢失")
        self.assertGreater(int(sb[y, x]), 120, "交叉处蓝路强度丢失")
        labels = _load_labels(os.path.join(self.out, "labels.png"))
        # 交叉点本身或其紧邻 3x3 邻域内应出现 BOTH 标签
        neighborhood = labels[max(0, y - 2):y + 3, max(0, x - 2):x + 3]
        self.assertIn(LABEL_BOTH, set(neighborhood.flatten().tolist()))

    def test_single_ink_points_are_one_sided(self):
        rx, ry = self.sample_json["features"]["red_only_point"]
        bx, by = self.sample_json["features"]["blue_only_point"]
        sr = _load_gray(os.path.join(self.out, "red_strength.png"))
        sb = _load_gray(os.path.join(self.out, "blue_strength.png"))
        self.assertGreater(int(sr[ry, rx]), 150)
        self.assertLess(int(sb[ry, rx]), 80)
        self.assertGreater(int(sb[by, bx]), 150)
        self.assertLess(int(sr[by, bx]), 80)

    def test_smudge_and_glare_are_suspect_never_single_ink(self):
        """需求 5: 存疑像素不会被分到只有一种墨。"""
        labels = _load_labels(os.path.join(self.out, "labels.png"))
        suspect = _load_gray(os.path.join(self.out, "suspect.png"))
        sx, sy = self.sample_json["features"]["smudge"]["center"]
        gx, gy = self.sample_json["features"]["glare"]["center"]

        # 擦痕中心区域: 存在黑块或残差存疑, 且没有任何红/蓝单色标签
        smudge_zone = labels[sy - 12:sy + 12, sx - 25:sx + 25]
        suspect_zone = suspect[sy - 12:sy + 12, sx - 25:sx + 25]
        self.assertTrue(((suspect_zone & SUSPECT_BLACK)
                         | (suspect_zone & SUSPECT_RESIDUAL)).any())
        self.assertNotIn(LABEL_RED, set(smudge_zone.flatten().tolist()))
        self.assertNotIn(LABEL_BLUE, set(smudge_zone.flatten().tolist()))

        # 反光中心: 过曝存疑
        self.assertTrue(
            (suspect[max(0, gy - 4):gy + 5, max(0, gx - 4):gx + 5]
             & SUSPECT_OVEREXPOSED).any()
        )
        glare_zone = labels[max(0, gy - 4):gy + 5, max(0, gx - 4):gx + 5]
        self.assertNotIn(LABEL_RED, set(glare_zone.flatten().tolist()))
        self.assertNotIn(LABEL_BLUE, set(glare_zone.flatten().tolist()))

        # 全局不变量: 任何存疑像素的标签都必须是 SUSPECT
        self.assertTrue(np.all(labels[suspect != 0] == LABEL_SUSPECT))

    def test_report_counts_match_label_image(self):
        labels = _load_labels(os.path.join(self.out, "labels.png"))
        suspect = _load_gray(os.path.join(self.out, "suspect.png"))
        c = self.report["counts"]
        self.assertEqual(c["red_only"], int((labels == LABEL_RED).sum()))
        self.assertEqual(c["blue_only"], int((labels == LABEL_BLUE).sum()))
        self.assertEqual(c["both"], int((labels == LABEL_BOTH).sum()))
        self.assertEqual(c["suspect_total"], int((labels == LABEL_SUSPECT).sum()))
        self.assertEqual(
            c["suspect_overexposed"],
            int((suspect & SUSPECT_OVEREXPOSED).astype(bool).sum()),
        )
        self.assertEqual(
            c["suspect_black"],
            int((suspect & SUSPECT_BLACK).astype(bool).sum()),
        )
        self.assertEqual(
            c["suspect_residual"],
            int((suspect & SUSPECT_RESIDUAL).astype(bool).sum()),
        )
        # 五类划分穷尽且互斥
        self.assertEqual(
            c["paper"] + c["red_only"] + c["blue_only"] + c["both"]
            + c["suspect_total"],
            c["total_pixels"],
        )

    def test_threshold_tuning_changes_counts_consistently(self):
        """调存疑门槛后, 报告统计必须和图中像素一致。"""
        relaxed_out = os.path.join(self.tmp, "sep_relaxed")
        cli_main([
            "separate", os.path.join(self.tmp, "sample.png"),
            "--out-dir", relaxed_out,
            "--boxes-json", os.path.join(self.tmp, "sample_boxes.json"),
            "--residual-threshold", "0.60",
            "--black-max-reflectance", "0.01",
        ])
        with open(os.path.join(relaxed_out, "report.json"),
                  encoding="utf-8") as fh:
            relaxed = json.load(fh)
        labels = _load_labels(os.path.join(relaxed_out, "labels.png"))
        suspect = _load_gray(os.path.join(relaxed_out, "suspect.png"))
        c = relaxed["counts"]
        self.assertEqual(c["suspect_black"],
                         int((suspect & SUSPECT_BLACK).astype(bool).sum()))
        self.assertEqual(c["suspect_residual"],
                         int((suspect & SUSPECT_RESIDUAL).astype(bool).sum()))
        self.assertEqual(c["suspect_total"], int((labels == LABEL_SUSPECT).sum()))
        # 放宽后存疑像素不应增多
        self.assertLessEqual(
            c["suspect_total"], self.report["counts"]["suspect_total"]
        )

    def test_mask_threshold_tuning(self):
        strict_out = os.path.join(self.tmp, "sep_strict")
        cli_main([
            "separate", os.path.join(self.tmp, "sample.png"),
            "--out-dir", strict_out,
            "--boxes-json", os.path.join(self.tmp, "sample_boxes.json"),
            "--mask-threshold", "0.45",
        ])
        strict_mask = _load_gray(os.path.join(strict_out, "red_mask.png"))
        base_mask = _load_gray(os.path.join(self.out, "red_mask.png"))
        # 提高阈值后红墨遮罩是默认结果的子集
        self.assertTrue(np.all(strict_mask[base_mask == 0] == 0))
        self.assertLess(strict_mask.sum(), base_mask.sum())

    def test_inspect_command_reports_pixel_data(self):
        x, y = self.sample_json["features"]["crossing"]
        cli_main([
            "inspect", os.path.join(self.tmp, "sample.png"),
            "--red-strength", os.path.join(self.out, "red_strength.png"),
            "--blue-strength", os.path.join(self.out, "blue_strength.png"),
            "--suspect", os.path.join(self.out, "suspect.png"),
            "--points", f"{x},{y}",
        ])

    def test_html_proof_is_self_contained_and_matches_images(self):
        import base64
        import re
        import zlib

        w, h = self.report["image_size"]
        html_path = os.path.join(self.out, "proof.html")
        html = open(html_path, encoding="utf-8").read()
        # 无任何外部资源引用
        self.assertIsNone(
            re.search(r'(src|href)\s*=\s*["\']https?:', html)
        )
        ww, hh = map(int, re.search(
            r"const W = (\d+), H = (\d+);", html
        ).groups())
        self.assertEqual((ww, hh), (w, h))
        b64 = re.search(r'const b64 = "([^"]+)"', html).group(1)
        packed = np.frombuffer(
            zlib.decompress(base64.b64decode(b64)), dtype=np.uint8
        ).reshape(h, w, 7)

        sr = _load_gray(os.path.join(self.out, "red_strength.png"))
        sb = _load_gray(os.path.join(self.out, "blue_strength.png"))
        suspect = _load_gray(os.path.join(self.out, "suspect.png"))
        original = np.asarray(
            Image.open(os.path.join(self.tmp, "sample.png"))
        )
        np.testing.assert_array_equal(packed[..., 0:3], original)
        np.testing.assert_array_equal(packed[..., 3], sr)
        np.testing.assert_array_equal(packed[..., 4], sb)
        np.testing.assert_array_equal(packed[..., 6] & 7, suspect)


class ReferenceWarningTest(unittest.TestCase):
    def test_close_inks_trigger_warning(self):
        k = np.array([0.5, 0.5, 0.5], dtype=np.float32)
        paper_stats = [{"n": 100, "mean": [230, 230, 230],
                        "median": [230, 230, 230], "std": [2, 2, 2],
                        "min": [220] * 3, "max": [240] * 3}]
        ink_stats = {"n": 50, "mean": [100] * 3, "median": [100] * 3,
                     "std": [10] * 3, "min": [80] * 3, "max": [120] * 3}
        warnings_out = reference_quality(
            paper_stats, ink_stats, ink_stats, k, k.copy()
        )
        codes = {w["code"] for w in warnings_out}
        self.assertIn("inks_too_close", codes)

    def test_heterogeneous_paper_triggers_warning(self):
        paper_stats = [{"n": 100, "mean": [128, 128, 128],
                        "median": [128, 128, 128], "std": [60, 60, 60],
                        "min": [0] * 3, "max": [255] * 3}]
        ink_stats = {"n": 50, "mean": [100] * 3, "median": [100] * 3,
                     "std": [10] * 3, "min": [80] * 3, "max": [120] * 3}
        k_red = np.array([0.1, 0.7, 0.8], dtype=np.float32)
        k_blue = np.array([0.8, 0.4, 0.1], dtype=np.float32)
        warnings_out = reference_quality(
            paper_stats, ink_stats, ink_stats, k_red, k_blue
        )
        self.assertIn("paper_heterogeneous",
                      {w["code"] for w in warnings_out})


class IlluminationCorrectionTest(unittest.TestCase):
    def test_black_block_path_on_synthetic_image(self):
        """压成黑块的像素必须进存疑, 且不进任何单色遮罩。"""
        from inksep.unmixing import classify

        h = w = 40
        paper = np.array([230, 224, 212], dtype=np.float32)
        rgb = np.broadcast_to(paper, (h, w, 3)).copy()
        rgb[10:20, 10:20] = [12, 10, 14]          # 纯黑块
        rgb[25:30, 5:35] = [225, 120, 110]        # 红墨条
        field = np.broadcast_to(paper / 255.0, (h, w, 3)).copy()
        k_red = np.array([0.05, 0.7, 0.8], dtype=np.float32)
        k_blue = np.array([0.8, 0.5, 0.1], dtype=np.float32)
        res = classify(rgb.astype(np.uint8), field, k_red, k_blue)

        self.assertTrue(res["suspect"][15, 15] & SUSPECT_BLACK)
        self.assertEqual(int(res["labels"][15, 15]), LABEL_SUSPECT)
        self.assertFalse(res["red_mask"][15, 15])
        self.assertFalse(res["blue_mask"][15, 15])
        # 红墨条正常识别为红, 未被存疑污染
        self.assertEqual(int(res["labels"][27, 20]), LABEL_RED)
        self.assertTrue(res["red_mask"][27, 20])

    def test_paper_field_tracks_vignette(self):
        """亮度校正后, 干净纸区域的吸收度应接近 0 (暗角被消除)。"""
        rgb01, _ = build_sample()
        rgb = (rgb01 * 255).astype(np.uint8)
        h, w = rgb.shape[:2]
        boxes = default_boxes(w, h)
        from inksep.reference import estimate_paper

        field, info, _ = estimate_paper(
            rgb, [tuple(b) for b in boxes["paper_boxes"]]
        )
        # 取一处不靠近任何特征的干净纸点 (左下角)
        y, x = 440, 60
        residual_absorb = abs(
            -np.log(rgb01[y, x].mean()) + np.log(field[y, x].mean())
        )
        self.assertLess(float(residual_absorb), 0.05)
        self.assertIn(info["method"], {"quadratic_irls", "global_mean_fallback"})


if __name__ == "__main__":
    unittest.main(verbosity=2)
