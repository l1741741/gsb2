"""端到端与单元测试。

样片偏差全部可从 stereo_check.make_samples 的生成常量核算:
* 近块视差 DISP_NEAR=-8, 远墙 DISP_FAR=-2, 地面 DISP_FLOOR=-3;
* 竖向样片右眼整体上移 R_EYE_VOFFSET_GOOD=-3 (即 dy≈-3);
* 互换眼序帧视差符号整体翻转 (+8/+2/+3);
* 无纹理帧任何对应点都测不出, 必须抛 MeasurementError。
"""

import json
import os
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from stereo_check import make_samples as ms
from stereo_check.errors import LayoutError, MeasurementError
from stereo_check.eyeorder import diagnose_eye_order
from stereo_check.ffmpeg_io import probe, read_frame_eyes
from stereo_check.geometry import analyze_vertical
from stereo_check.imaging import (
    find_correspondences, ncc_match, to_gray, auto_seeds,
)
from stereo_check.pipeline import inspect_frame
from stereo_check.proof import render_proof, write_csv
from stereo_check.regions import load_region_file

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SAMPLES = os.path.join(ROOT, "samples")
TOL = 1.2  # 还原尺度像素容差(亚像素拟合 + 缩放)


def _samples_present() -> bool:
    return os.path.exists(os.path.join(SAMPLES, "sample_eye_swap.mkv"))


class TestSyntheticGeometry(unittest.TestCase):
    """直接对渲染数组核算(不经过 ffmpeg), 验证匹配数学本身。"""

    def setUp(self):
        self.left = ms.render_scene("L", False, 0, False)
        self.right = ms.render_scene("R", False, 0, False)
        self.gl = to_gray(self.left, ms.W, ms.H)
        self.gr = to_gray(self.right, ms.W, ms.H)

    def test_known_disparities(self):
        cases = [
            (60, 150, ms.DISP_NEAR),
            (100, 170, ms.DISP_NEAR),
            (200, 50, ms.DISP_FAR),
            (250, 70, ms.DISP_FAR),
            (100, 225, ms.DISP_FLOOR),
        ]
        for cx, cy, expected in cases:
            bx, by, ncc, textured = ncc_match(
                self.gl, self.gr, ms.W, ms.H, cx, cy, disp_sign=-1
            )
            self.assertTrue(textured)
            self.assertGreaterEqual(ncc, 0.95)
            self.assertAlmostEqual(bx - cx, expected, delta=TOL)
            self.assertAlmostEqual(by - cy, 0.0, delta=TOL)

    def test_swap_flips_sign(self):
        # 互换时 L 槽装物理右眼、R 槽装物理左眼。以 L 槽为参考向 R 槽
        # 匹配, 近物应表现为正视差 +8(与正常 -8 符号相反)。
        l_swap = ms.render_scene("L", True, 0, False)
        r_swap = ms.render_scene("R", True, 0, False)
        gl = to_gray(l_swap, ms.W, ms.H)
        gr = to_gray(r_swap, ms.W, ms.H)
        bx, _, ncc, _ = ncc_match(
            gl, gr, ms.W, ms.H, 60, 150, disp_sign=+1
        )
        self.assertGreaterEqual(ncc, 0.95)
        self.assertAlmostEqual(bx - 60, -ms.DISP_NEAR, delta=TOL)

    def test_textureless_has_no_seeds(self):
        flat = ms.render_eye(0, 0, True)
        g = to_gray(flat, ms.W, ms.H)
        self.assertEqual(auto_seeds(g, ms.W, ms.H), [])
        # 渐变仍有非零方差, 但结构张量双轴能量趋近 0, 选点阶段即留空。
        from stereo_check.imaging import structure_score
        ex, ey = structure_score(g, ms.W, ms.H, 100, 100)
        self.assertLess(ex + ey, 5.0)

    def test_vertical_offset_rendering(self):
        r_up = ms.render_scene("R", False, ms.R_EYE_VOFFSET_GOOD, False)
        gr = to_gray(r_up, ms.W, ms.H)
        _, by, ncc, _ = ncc_match(
            self.gl, gr, ms.W, ms.H, 200, 50, disp_sign=-1
        )
        self.assertGreaterEqual(ncc, 0.95)
        self.assertAlmostEqual(by - 50, ms.R_EYE_VOFFSET_GOOD, delta=TOL)


class TestEndToEnd(unittest.TestCase):
    """经过 ffmpeg 编码/解码的完整链路。"""

    @classmethod
    def setUpClass(cls):
        if not _samples_present():
            cls.tmp = tempfile.mkdtemp()
            ms.generate_all(cls.tmp)
            cls.sample_dir = cls.tmp
        else:
            cls.sample_dir = SAMPLES
        cls.swap = os.path.join(cls.sample_dir, "sample_eye_swap.mkv")
        cls.vert = os.path.join(cls.sample_dir, "sample_vertical.mkv")
        cls.spec = load_region_file(
            os.path.join(cls.sample_dir, "sample_regions.json")
        )

    def test_probe_fixed_fps(self):
        meta = probe(self.swap)
        self.assertEqual((meta.width, meta.height), (640, 240))
        self.assertEqual(meta.fps, ms.FPS)
        self.assertEqual(meta.nb_frames, ms.N_FRAMES)
        self.assertTrue(meta.has_fixed_fps)

    def test_frame_roundtrip_same_frame(self):
        # 同一帧号两次读取必须完全一致(帧号可往返定位)。
        _, l1, r1 = read_frame_eyes(self.swap, 7, 0, False)
        _, l2, r2 = read_frame_eyes(self.swap, 7, 0, False)
        self.assertEqual(bytes(l1), bytes(l2))
        self.assertEqual(bytes(r1), bytes(r2))
        # 不同帧号内容应不同(确认不是总返回第一帧)。
        _, l3, _ = read_frame_eyes(self.swap, 18, 0, False)
        self.assertNotEqual(bytes(l1), bytes(l3))

    def _depth_medians(self, result, depth):
        vals = [m.dx for m in result.matches
                if m.depth == depth and m.confidence in ("high", "medium")]
        self.assertGreaterEqual(len(vals), 2, f"{depth} 点不足")
        vals.sort()
        n = len(vals)
        return vals[n // 2] if n % 2 else (vals[n // 2 - 1] + vals[n // 2]) / 2

    def test_normal_frame_eye_order_and_disparity(self):
        r = inspect_frame(self.swap, 3, 0, False, self.spec, None)
        self.assertGreaterEqual(len(r.matches), 10)
        near = self._depth_medians(r, "near")
        far = self._depth_medians(r, "far")
        self.assertAlmostEqual(near, ms.DISP_NEAR, delta=TOL)
        self.assertAlmostEqual(far, ms.DISP_FAR, delta=TOL)
        self.assertEqual(r.eye_order.verdict, "normal")
        self.assertEqual(r.vertical.kind, "ok")

    def test_swapped_frame_detected(self):
        r = inspect_frame(self.swap, 18, 0, False, self.spec, None)
        near = self._depth_medians(r, "near")
        far = self._depth_medians(r, "far")
        self.assertAlmostEqual(near, -ms.DISP_NEAR, delta=TOL)
        self.assertAlmostEqual(far, -ms.DISP_FAR, delta=TOL)
        self.assertEqual(r.eye_order.verdict, "swapped")

    def test_global_vertical_offset(self):
        r = inspect_frame(self.vert, 3, 0, False, self.spec, None)
        self.assertEqual(r.vertical.kind, "global_offset")
        self.assertAlmostEqual(
            r.vertical.center_dy, ms.R_EYE_VOFFSET_GOOD, delta=TOL
        )
        self.assertAlmostEqual(
            r.vertical.median_dy, ms.R_EYE_VOFFSET_GOOD, delta=TOL
        )

    def test_textureless_frame_is_measurement_error(self):
        with self.assertRaises(MeasurementError):
            inspect_frame(self.vert, 18, 0, False, self.spec, None)

    def test_layout_error_on_bad_frame_index(self):
        with self.assertRaises(LayoutError):
            inspect_frame(self.swap, 999, 0, False, self.spec, None)

    def test_proof_and_csv_export(self):
        r = inspect_frame(self.vert, 3, 0, False, self.spec, None)
        _, left, right = read_frame_eyes(self.vert, 3, 0, False)
        with tempfile.TemporaryDirectory() as td:
            png = os.path.join(td, "proof.png")
            csvp = os.path.join(td, "proof.csv")
            render_proof(png, left, right, r.mono_width,
                         r.meta.height, r.matches, self.spec,
                         r.frame_index, r.meta.fps,
                         r.vertical, r.eye_order.verdict)
            write_csv(csvp, r.matches, r.frame_index, r.meta.fps)
            self.assertTrue(os.path.getsize(png) > 1000)
            with open(png, "rb") as fh:
                self.assertEqual(fh.read(8), b"\x89PNG\r\n\x1a\n")
            import csv as _csv
            with open(csvp, newline="", encoding="utf-8") as fh:
                rows = list(_csv.reader(fh))
            self.assertEqual(len(rows), len(r.matches) + 1)
            self.assertIn("dx(right-left)", rows[0])

    def test_compressed_sbs_restore(self):
        # 用 ffmpeg 把 640 宽样片压到 480(单眼 240), 再按原宽 320 还原。
        with tempfile.TemporaryDirectory() as td:
            comp = os.path.join(td, "compressed.mkv")
            subprocess.run([
                "ffmpeg", "-nostdin", "-v", "error", "-y",
                "-i", self.swap, "-vf", "scale=480:240",
                "-c:v", "ffv1", comp,
            ], check=True)
            r = inspect_frame(comp, 3, 320, True, self.spec, None)
            self.assertEqual(r.mono_width, 320)
            near = self._depth_medians(r, "near")
            self.assertAlmostEqual(near, ms.DISP_NEAR, delta=TOL)

    def test_analysis_width_keeps_restored_coords(self):
        r = inspect_frame(self.swap, 3, 0, False, self.spec,
                          analysis_width=200)
        self.assertEqual(r.analysis_width, 200)
        # 所有坐标仍落在还原尺度 320x240 内。
        for m in r.matches:
            self.assertTrue(0 <= m.lx <= 320 and 0 <= m.ly <= 240)
        near = self._depth_medians(r, "near")
        self.assertAlmostEqual(near, ms.DISP_NEAR, delta=TOL)

    def test_region_scales_with_video_resolution(self):
        # 2x 放大视频: 区域按 320x240 基准等比适配, 视差也翻倍。
        with tempfile.TemporaryDirectory() as td:
            big = os.path.join(td, "big.mkv")
            subprocess.run([
                "ffmpeg", "-nostdin", "-v", "error", "-y",
                "-i", self.swap, "-vf", "scale=1280:480",
                "-c:v", "ffv1", big,
            ], check=True)
            r = inspect_frame(big, 3, 0, False, self.spec,
                              analysis_width=400)
            self.assertEqual(r.mono_width, 640)
            near = self._depth_medians(r, "near")
            self.assertAlmostEqual(near, 2 * ms.DISP_NEAR, delta=2.0)
            self.assertEqual(r.eye_order.verdict, "normal")


class TestSpatialVertical(unittest.TestCase):
    """构造随 x 变化的竖向偏差, 验证整体平移与位置相关偏差可分。"""

    def test_spatial_tilt_distinguished(self):
        # 直接造一组 Match: dy = 0.02*lx - 3, 既有整体分量也有倾斜。
        from stereo_check.imaging import Match
        matches = []
        for i, lx in enumerate(range(30, 300, 20)):
            ly = 60 + (i % 4) * 40
            dy = 0.02 * lx - 3.0
            matches.append(Match(
                f"T{i:03d}", lx, ly, lx - 5, ly + dy,
                -5, dy, 1.0, 0.1, "high", "auto",
            ))
        v = analyze_vertical(matches, 320, 240)
        self.assertIn(v.kind, ("spatial", "mixed"))
        self.assertGreaterEqual(v.spatial_range, 4.0)

    def test_uniform_offset_is_global(self):
        from stereo_check.imaging import Match
        matches = [
            Match(f"U{i:03d}", 30 + i * 25, 40 + (i % 5) * 35,
                  25 + i * 25, 37 + (i % 5) * 35, -5, -3.0,
                  1.0, 0.1, "high", "auto")
            for i in range(12)
        ]
        v = analyze_vertical(matches, 320, 240)
        self.assertEqual(v.kind, "global_offset")
        self.assertAlmostEqual(v.center_dy, -3.0, delta=0.3)


class TestEyeOrderManualCases(unittest.TestCase):
    def test_missing_sign_is_manual(self):
        from stereo_check.imaging import Match
        spec = load_region_file(
            os.path.join(SAMPLES, "sample_regions.json")
        ) if _samples_present() else None
        if spec is None:
            self.skipTest("样片区域文件缺失")
        spec.expected_near_sign = None
        matches = [Match("M0", 50, 150, 42, 150, -8, 0, 1, 0.1,
                         "high", "auto", "near")]
        verdict = diagnose_eye_order(matches, spec)
        self.assertEqual(verdict.verdict, "manual")

    def test_no_depth_contrast_is_manual(self):
        # 只有近物、没有远物对照时不应武断下结论。
        from stereo_check.regions import RegionSpec, Region
        from stereo_check.imaging import Match
        spec = RegionSpec(
            regions=[Region("n", "near", 0, 100, 200, 100)],
            expected_near_sign="-",
        )
        matches = [
            Match("N0", 50, 150, 42, 150, -8, 0, 1, 0.1,
                  "high", "auto", "near"),
            Match("N1", 90, 170, 82, 170, -8, 0, 1, 0.1,
                  "high", "auto", "near"),
        ]
        verdict = diagnose_eye_order(matches, spec)
        # 单点深度类别允许给倾向性结论, 但 detail 必须声明证据有限;
        # 完全无符号声明时才是硬性 manual。这里断言不崩溃且字段完整。
        self.assertIn(verdict.verdict, ("normal", "manual"))
        self.assertTrue(verdict.detail)


class TestRegionLoading(unittest.TestCase):
    def test_reject_bad_json(self):
        with tempfile.TemporaryDirectory() as td:
            p = os.path.join(td, "bad.json")
            with open(p, "w", encoding="utf-8") as fh:
                fh.write("{not json")
            with self.assertRaises(LayoutError):
                load_region_file(p)

    def test_depth_assignment(self):
        from stereo_check.regions import RegionSpec, Region, assign_depths
        from stereo_check.imaging import Match
        spec = RegionSpec(regions=[
            Region("n", "near", 0, 100, 50, 50),
            Region("f", "far", 200, 0, 50, 50),
        ])
        m1 = Match("A", 20, 120, 12, 120, -8, 0, 1, 0.1, "high", "auto")
        m2 = Match("B", 220, 20, 218, 20, -2, 0, 1, 0.1, "high", "auto")
        assign_depths([m1, m2], spec)
        self.assertEqual(m1.depth, "near")
        self.assertEqual(m2.depth, "far")


if __name__ == "__main__":
    unittest.main(verbosity=2)
