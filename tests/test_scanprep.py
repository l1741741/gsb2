"""scanprep 验证测试：边缘色带、多保护区重叠裁决、淡线保留、
过暗提示、原图不被覆盖。运行：python -m unittest discover -s tests -v
"""

from __future__ import annotations

import hashlib
import json
import shutil
import tempfile
import unittest
from pathlib import Path

import numpy as np
from PIL import Image

from scanprep.pipeline import load_image, process
from scanprep.protect import label_map, overlap_mask
from scanprep.config import Region
from scanprep.samples import make_grid_sample, make_weakline_sample


def read(path):
    with Image.open(path) as im:
        return np.asarray(im, dtype=np.float64) / 255.0


class SampleCase(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = Path(tempfile.mkdtemp(prefix="scanprep_test_"))
        cls.grid = make_grid_sample(cls.tmp / "grid")
        cls.weak = make_weakline_sample(cls.tmp / "weak")

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)


class TestGridSample(SampleCase):
    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.result = process(cls.grid["config"])
        cls.out_dir = cls.grid["config"].parent / "out_grid"

    def test_outputs_exist_and_aligned(self):
        with Image.open(self.grid["image"]) as orig:
            for key in ("corrected", "clean", "uncertain"):
                with Image.open(self.result.outputs[key]) as out:
                    self.assertEqual(out.size, orig.size, f"{key} 尺寸应与原图一致")
        self.assertIn("contact", self.result.outputs)

    def test_original_not_modified(self):
        digest = hashlib.sha256(self.grid["image"].read_bytes()).hexdigest()
        self.assertEqual(digest, self.result.report["input_sha256"])

    def test_uneven_illumination_flattened(self):
        """校正后纸面背景应接近均匀且被提亮（不是统一减亮度）。"""
        orig = read(self.grid["image"]).mean(axis=-1)
        corrected = read(self.out_dir / "grid_sample_corrected.png")
        lum = corrected.mean(axis=-1)
        # 两块无内容的纸面区域（一亮一暗），校正后应趋于一致
        sa = slice(100, 180), slice(60, 140)
        sb = slice(380, 440), slice(5, 85)  # 照明场最暗的左缘一带
        pa, pb = np.percentile(lum[sa], 90), np.percentile(lum[sb], 90)
        self.assertAlmostEqual(float(pa), float(pb), delta=0.05)
        # 原本较暗的区域应被提亮到接近参考白，而非整体压暗
        self.assertGreater(pb, np.percentile(orig[sb], 90) + 0.05)
        self.assertGreater(pa, 0.78)

    def test_no_banding_at_tile_boundaries(self):
        """校正图在背景估计分块边界（64px 网格）处不应出现台阶。"""
        corrected = read(self.out_dir / "grid_sample_corrected.png")
        lum = corrected.mean(axis=-1)
        # 干净纸面带（避开保护区与网格线行）
        band = lum[30:70, 100:700]
        diffs = np.abs(np.diff(band, axis=1)).mean(axis=0)  # 每列边界的平均跳变
        # 网格线列（x%40==0）本身有真实跳变，两边集合都剔除
        cols = [x for x in range(100, 699) if x % 40 > 1]
        tile_edges = [x - 100 for x in cols if x % 64 == 0]
        others = [x - 100 for x in cols if x % 64 != 0]
        self.assertTrue(tile_edges, "测试带内应包含分块边界列")
        edge_jump = diffs[tile_edges].mean()
        self.assertLess(edge_jump, diffs[others].mean() * 3 + 0.01)

    def test_no_halo_around_keep_region(self):
        """保护区外沿一圈的背景应与远处纸面一致（无新色带/晕圈）。"""
        corrected = read(self.out_dir / "grid_sample_corrected.png")
        lum = corrected.mean(axis=-1)
        # 照片保护区 (90,360,220,150)，取其下方 12px 处一条纸面带
        near = lum[522:530, 120:280]
        far = lum[560:590, 400:600]
        self.assertAlmostEqual(
            float(np.percentile(near, 90)), float(np.percentile(far, 90)), delta=0.06
        )

    def test_keep_region_preserves_original_pixels(self):
        """图章中心（keep 区）应与原图一致。"""
        orig = read(self.grid["image"])
        corrected = read(self.out_dir / "grid_sample_corrected.png")
        seal_patch_o = orig[140:160, 550:570]
        seal_patch_c = corrected[140:160, 550:570]
        np.testing.assert_allclose(seal_patch_o, seal_patch_c, atol=2 / 255)

    def test_overlap_resolution_and_marking(self):
        """淡线区(0) 与图章区(10) 重叠处归图章；重叠在未确信图标紫。"""
        cfg = json.loads(self.grid["config"].read_text(encoding="utf-8"))
        regions = [
            Region(
                name=p.get("name", f"r{i}"),
                type=p.get("type", "keep"),
                rect=tuple(p["rect"]),
                priority=int(p.get("priority", 0)),
                order=i,
            )
            for i, p in enumerate(cfg["protected"])
        ]
        shape = (600, 800)
        labels = label_map(regions, shape)
        # 重叠区中一点：x=520, y=150（在淡线区与图章保护框内）
        seal_idx = next(i for i, r in enumerate(regions) if r.name == "seal")
        self.assertEqual(labels[150, 520], seal_idx)
        # 淡线区独占部分仍归淡线区
        faint_idx = next(i for i, r in enumerate(regions) if r.name == "pencil_area")
        self.assertEqual(labels[120, 350], faint_idx)
        # 重叠掩膜非空且与未确信图紫色一致
        om = overlap_mask(regions, shape)
        self.assertTrue(om[150, 520])
        uncertain = read(self.out_dir / "grid_sample_uncertain.png")
        purple = np.array([170, 40, 200]) / 255.0
        np.testing.assert_allclose(uncertain[150, 520], purple, atol=2 / 255)
        self.assertGreater(self.result.report["uncertain"]["overlap_pixels"], 0)

    def test_faint_lines_survive_clean_plate(self):
        """清稿后淡铅笔线仍应与背景有可分辨的对比。"""
        clean = read(self.out_dir / "grid_sample_clean.png")
        lum = clean.mean(axis=-1)
        # 区外淡线：|x - y - 280| < 1 → 取 y=340, x=620（避开网格线）
        y, x = 340, 620
        line_val = lum[y, x]
        bg_val = np.median(lum[y - 6 : y - 2, x - 10 : x + 10])
        self.assertLess(line_val, bg_val - 0.05)

    def test_no_dark_warning_when_blank_samples_cover(self):
        """网格样本照明不算过暗且空白采样充分，不应有红色未确信区。"""
        self.assertEqual(
            self.result.report["uncertain"]["dark_no_reference_pixels"], 0
        )


class TestWeaklineSample(SampleCase):
    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.result = process(cls.weak["config"])
        cls.out_dir = cls.weak["config"].parent / "out_weakline"

    def test_dark_corner_flagged(self):
        """右下角过暗且无空白依据 → 未确信图红色 + 报告告警。"""
        report = self.result.report
        self.assertGreater(report["uncertain"]["dark_no_reference_pixels"], 0)
        self.assertTrue(any("过暗" in w for w in self.result.warnings))
        uncertain = read(self.out_dir / "weakline_sample_uncertain.png")
        red = np.array([220, 30, 30]) / 255.0
        np.testing.assert_allclose(uncertain[390, 590], red, atol=2 / 255)

    def test_weak_lines_preserved_across_keep_boundary(self):
        """三条弱线横穿 keep 区边界，区外部分清稿后仍可见。"""
        clean = read(self.out_dir / "weakline_sample_clean.png")
        for i, depth in enumerate((0.92, 0.85, 0.75)):
            y = 90 + i * 60
            line_val = clean[y, 150]  # keep 区 (x 250..390) 之外
            bg_val = np.median(clean[y - 8 : y - 3, 130:170])
            self.assertLess(
                float(line_val), float(bg_val) - 0.03,
                f"第 {i+1} 条弱线（{depth}）在清稿中丢失",
            )

    def test_keep_region_untouched(self):
        orig = read(self.weak["image"])
        corrected = read(self.out_dir / "weakline_sample_corrected.png")
        np.testing.assert_allclose(
            orig[100:120, 300:320], corrected[100:120, 300:320], atol=2 / 255
        )


class TestSafety(SampleCase):
    def test_output_never_overwrites_input(self):
        """把 output_dir 指到输入目录也不会覆盖原图（文件名必带后缀）。"""
        cfg_data = json.loads(self.weak["config"].read_text(encoding="utf-8"))
        cfg_data["output_dir"] = "."
        cfg_path = self.weak["config"].parent / "same_dir.config.json"
        cfg_path.write_text(json.dumps(cfg_data), encoding="utf-8")
        before = hashlib.sha256(self.weak["image"].read_bytes()).hexdigest()
        result = process(cfg_path)
        after = hashlib.sha256(self.weak["image"].read_bytes()).hexdigest()
        self.assertEqual(before, after)
        for p in result.outputs.values():
            self.assertNotEqual(Path(p).resolve(), self.weak["image"].resolve())
        # 清理写在样本目录里的输出
        for p in result.outputs.values():
            Path(p).unlink(missing_ok=True)
        Path(result.report_path).unlink(missing_ok=True)

    def test_refuse_when_output_path_equals_input(self):
        """构造输出路径等于输入路径的情形必须报错。"""
        from scanprep.pipeline import _save

        with self.assertRaises(ValueError):
            _save(np.zeros((4, 4)), self.weak["image"], self.weak["image"])


if __name__ == "__main__":
    unittest.main()
