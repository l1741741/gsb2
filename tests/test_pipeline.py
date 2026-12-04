"""colorcheck 单元/端到端测试。

运行:
    .venv/bin/python -m unittest tests.test_pipeline -v

样片不存在时会先调用 tools/make_samples.py 生成（需要本机 ffmpeg）。
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest

import numpy as np

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

from colorcheck.chroma import (  # noqa: E402
    chroma_plane_dims,
    upsample_plane,
)
from colorcheck.cli import run  # noqa: E402
from colorcheck.color import (  # noqa: E402
    MATRIX_BT601,
    MATRIX_BT709,
    RANGE_FULL,
    RANGE_LIMITED,
    convert_yuv_to_rgb,
)
from colorcheck.ffmpeg_io import (  # noqa: E402
    UnsupportedInputError,
    probe_video,
    decode_frame_raw,
)
from colorcheck.interpret import (  # noqa: E402
    STATUS_CONFIRMED,
    STATUS_INTERVENTION,
    STATUS_OVERRIDE,
    STATUS_SIDECAR,
    load_sidecar,
    resolve_interpretation,
)
from colorcheck.report import (  # noqa: E402
    PANEL_ORDER,
    build_all_interpretations,
    parse_probe,
)

SAMPLE_DIR = os.path.join(ROOT, "samples", "generated")


def ensure_samples():
    if not os.path.isdir(SAMPLE_DIR) or not os.listdir(SAMPLE_DIR):
        subprocess.run(
            [sys.executable, os.path.join(ROOT, "tools", "make_samples.py")],
            check=True,
        )


class ColorMathTests(unittest.TestCase):
    def test_gray_identity_limited(self):
        """中性灰（Cb=Cr=128）在任何矩阵下 R=G=B，有限范围 16->0, 235->255。"""
        for matrix in (MATRIX_BT601, MATRIX_BT709):
            y = np.array([[16, 128, 235]], dtype=np.uint8)
            c = np.array([[128, 128, 128]], dtype=np.uint8)
            rgb, fl = convert_yuv_to_rgb(y, c, c, matrix, RANGE_LIMITED)
            for col in range(rgb.shape[1]):
                px = rgb[0, col]
                self.assertEqual(px[0], px[1])
                self.assertEqual(px[1], px[2])
            self.assertEqual(list(rgb[0, 0]), [0, 0, 0])
            self.assertEqual(list(rgb[0, 2]), [255, 255, 255])
            self.assertAlmostEqual(fl[0, 0, 0], 0.0)
            self.assertAlmostEqual(fl[0, 2, 0], 255.0)

    def test_gray_identity_full(self):
        y = np.array([[0, 255]], dtype=np.uint8)
        c = np.array([[128, 128]], dtype=np.uint8)
        rgb, _ = convert_yuv_to_rgb(y, c, c, MATRIX_BT709, RANGE_FULL)
        self.assertEqual(list(rgb[0, 0]), [0, 0, 0])
        self.assertEqual(list(rgb[0, 1]), [255, 255, 255])

    def test_matrix_diff_on_saturated_color(self):
        """同一饱和红色 YUV，601 与 709 的 RGB 必须不同（矩阵可辨识）。"""
        # BT.709 limited 下饱和红 (235,32,32) 的正变换近似码值
        y = np.array([[63]], dtype=np.uint8)
        cb = np.array([[102]], dtype=np.uint8)
        cr = np.array([[240]], dtype=np.uint8)
        rgb709, _ = convert_yuv_to_rgb(y, cb, cr, MATRIX_BT709, RANGE_LIMITED)
        rgb601, _ = convert_yuv_to_rgb(y, cb, cr, MATRIX_BT601, RANGE_LIMITED)
        self.assertNotEqual(list(rgb709[0, 0]), list(rgb601[0, 0]))
        self.assertGreater(
            abs(int(rgb709[0, 0, 0]) - int(rgb601[0, 0, 0])), 5)

    def test_clipping_detects_out_of_range(self):
        # 有限范围把 Y=0（低于 16）判为负 -> 截断
        y = np.array([[0]], dtype=np.uint8)
        c = np.array([[128]], dtype=np.uint8)
        rgb, fl = convert_yuv_to_rgb(y, c, c, MATRIX_BT709, RANGE_LIMITED)
        self.assertEqual(list(rgb[0, 0]), [0, 0, 0])      # 截断后
        self.assertTrue((fl < 0).all())                    # 截断前为负
        # 全范围解释同一码值则不截断
        rgb2, fl2 = convert_yuv_to_rgb(y, c, c, MATRIX_BT709, RANGE_FULL)
        self.assertEqual(list(rgb2[0, 0]), [0, 0, 0])
        self.assertTrue((fl2 == 0).all())


class ChromaOddSizeTests(unittest.TestCase):
    """奇数画面 + 色度共享区边缘：坐标必须严格对得上。"""

    def test_plane_dims_ceil(self):
        self.assertEqual(chroma_plane_dims(639, 361), (320, 181))
        self.assertEqual(chroma_plane_dims(640, 360), (320, 180))
        self.assertEqual(chroma_plane_dims(5, 3), (3, 2))

    def test_left_siting_replication_odd(self):
        # 3x3 亮度 -> 2x2 色度，给色度唯一编号，验证最近邻映射
        plane = np.array([[10, 20], [30, 40]], dtype=np.uint8)
        up = upsample_plane(plane, 3, 3, "left")
        # 亮度 (x,y)->(x//2,y//2)；最后一行/列（索引 2）复制边缘样本
        expected = np.array([
            [10, 10, 20],
            [10, 10, 20],
            [30, 30, 40],
        ], dtype=np.uint8)
        np.testing.assert_array_equal(up, expected)

    def test_center_siting_edges_odd(self):
        plane = np.array([[0, 100], [200, 255]], dtype=np.uint8)
        up = upsample_plane(plane, 3, 3, "center")
        # 亮度偶数像素与色度样本同位：(0,0)->色度(0,0)=0，
        # 右下角 (2,2) 为偶偶坐标 -> 色度 (1,1)=255
        self.assertEqual(up[0, 0], 0)
        self.assertEqual(up[2, 2], 255)
        # 中心亮度 (1,1) 为奇奇坐标，四邻居等权，逐级定点 //2
        self.assertEqual(up[1, 1], 138)
        self.assertEqual(up.shape, (3, 3))

    def test_center_matches_bilinear_reference(self):
        """与独立的教科书双线性参照（色度中心在 2c+0.5）逐点差 <=1。"""
        def reference(pl, W, H):
            cw, chh = (W + 1) // 2, (H + 1) // 2
            cx = np.arange(cw) * 2 + 0.5
            cy = np.arange(chh) * 2 + 0.5
            out = np.zeros((H, W), np.uint8)

            def interp(pos, centers, n):
                if pos <= centers[0]:
                    return 0, 0, 0.0
                if pos >= centers[-1]:
                    return n - 1, n - 1, 0.0
                i = int(np.searchsorted(centers, pos) - 1)
                return i, i + 1, (pos - centers[i]) / (centers[i + 1] - centers[i])

            for yy in range(H):
                for xx in range(W):
                    x0, x1, wx = interp(xx + 0.5, cx, cw)
                    y0, y1, wy = interp(yy + 0.5, cy, chh)
                    v = (pl[y0, x0] * (1 - wx) * (1 - wy)
                         + pl[y1, x0] * (1 - wx) * wy
                         + pl[y0, x1] * wx * (1 - wy)
                         + pl[y1, x1] * wx * wy)
                    out[yy, xx] = int(np.floor(v + 0.5))
            return out

        rng = np.random.default_rng(7)
        for W, H, pl in [
            (4, 4, np.array([[0, 100], [200, 255]], np.uint8)),
            (3, 3, np.array([[0, 100], [200, 255]], np.uint8)),
            (7, 5, np.arange(12).reshape(3, 4).astype(np.uint8)),
            (11, 9, rng.integers(0, 256, (5, 6)).astype(np.uint8)),
        ]:
            mine = upsample_plane(pl, W, H, "center")
            ref = reference(pl, W, H)
            self.assertLessEqual(np.abs(mine.astype(int) - ref.astype(int)).max(),
                                 1, f"{W}x{H} 与双线性参照差异超过 1")

    def test_unsupported_location_rejected(self):
        plane = np.zeros((2, 2), np.uint8)
        with self.assertRaises(ValueError):
            upsample_plane(plane, 4, 4, "bottom-left")


class PipelineTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        ensure_samples()

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="colorcheck-test-")

    def _out(self, name):
        return os.path.join(self.tmp, name)

    def test_tagged_file_confirmed_and_lossless(self):
        path = os.path.join(SAMPLE_DIR, "sample_709_tagged.mp4")
        info = probe_video(path, 0)
        self.assertEqual((info.width, info.height), (640, 360))
        self.assertEqual(info.pix_fmt, "yuv420p")
        y, cb, cr = decode_frame_raw(info)
        # 无损样片灰阶码值精确
        self.assertEqual(int(y[10, 10]), 10 * 256 // 640)
        interp = resolve_interpretation(info, None, None, None, None)
        self.assertEqual(interp.status, STATUS_CONFIRMED)
        self.assertEqual(interp.canonical,
                         {"matrix": MATRIX_BT709, "range": RANGE_LIMITED})

    def test_missing_tags_requires_intervention(self):
        path = os.path.join(SAMPLE_DIR, "sample_missing_tags.mp4")
        # 移开自动 sidecar
        sc = path + ".colorcheck.json"
        backed = sc + ".bak"
        if os.path.exists(sc):
            os.rename(sc, backed)
        try:
            info = probe_video(path, 0)
            interp = resolve_interpretation(info, None, None, None, None)
            self.assertEqual(interp.status, STATUS_INTERVENTION)
            self.assertIsNone(interp.canonical)
            self.assertEqual(interp.matrix.status, STATUS_INTERVENTION)
            self.assertEqual(interp.sample_range.status, STATUS_INTERVENTION)
        finally:
            if os.path.exists(backed):
                os.rename(backed, sc)

    def test_sidecar_resolves_without_guessing(self):
        path = os.path.join(SAMPLE_DIR, "sample_missing_tags.mp4")
        data, used = load_sidecar(path, None, 0)
        self.assertIsNotNone(data)
        info = probe_video(path, 0)
        interp = resolve_interpretation(info, None, None, data, used)
        self.assertEqual(interp.status, STATUS_SIDECAR)
        self.assertEqual(interp.canonical["matrix"], MATRIX_BT709)

    def test_cli_override_wins_over_wrong_tags(self):
        path = os.path.join(SAMPLE_DIR, "sample_wrong_matrix.mp4")
        info = probe_video(path, 0)
        # 标签声称 601
        self.assertEqual(info.stream_tags.matrix, MATRIX_BT601)
        interp = resolve_interpretation(
            info, MATRIX_BT709, RANGE_LIMITED, None, None
        )
        self.assertEqual(interp.status, STATUS_OVERRIDE)
        self.assertEqual(interp.matrix.value, MATRIX_BT709)
        self.assertEqual(interp.matrix.source, "cli")

    def test_wrong_range_tag_vs_override(self):
        path = os.path.join(SAMPLE_DIR, "sample_wrong_range.mp4")
        info = probe_video(path, 0)
        self.assertEqual(info.stream_tags.sample_range, RANGE_LIMITED)
        # 内容其实是全范围：用 full 覆盖
        interp = resolve_interpretation(
            info, None, RANGE_FULL, None, None
        )
        self.assertEqual(interp.sample_range.value, RANGE_FULL)
        self.assertEqual(interp.status, STATUS_OVERRIDE)

    def test_cli_end_to_end_outputs_and_exit_codes(self):
        path = os.path.join(SAMPLE_DIR, "sample_709_tagged.mp4")
        out = self._out("a")
        code = run([path, "-f", "0", "--probe", "10,10",
                    "--probe", "0,180,79,269", "--singles",
                    "--out-dir", out])
        self.assertEqual(code, 0)
        files = os.listdir(out)
        self.assertIn("sample_709_tagged_f0_montage.png", files)
        self.assertIn("sample_709_tagged_f0_report.json", files)
        self.assertEqual(len([f for f in files if f.endswith(".png")]), 5)
        report = json.load(open(
            os.path.join(out, "sample_709_tagged_f0_report.json")))
        self.assertEqual(len(report["grid"]), 4)
        self.assertEqual([g["name"] for g in report["grid"]],
                         ["709_limited", "709_full",
                          "601_limited", "601_full"])
        canonical = [g["name"] for g in report["grid"] if g["is_canonical"]]
        self.assertEqual(canonical, ["709_limited"])

        # 无 sidecar 的漏标签文件 -> 退出码 2
        path2 = os.path.join(SAMPLE_DIR, "sample_missing_tags.mp4")
        sc = path2 + ".colorcheck.json"
        backed = sc + ".bak"
        if os.path.exists(sc):
            os.rename(sc, backed)
        try:
            code2 = run([path2, "--out-dir", self._out("b")])
            self.assertEqual(code2, 2)
        finally:
            if os.path.exists(backed):
                os.rename(backed, sc)

    def test_frame_display_order_selection(self):
        # 静态样片各帧一致，但帧号选择必须稳定且越界报错
        path = os.path.join(SAMPLE_DIR, "sample_709_tagged.mp4")
        info0 = probe_video(path, 0)
        info11 = probe_video(path, 11)
        self.assertEqual(info0.frame_index, 0)
        self.assertEqual(info11.frame_index, 11)
        with self.assertRaises(UnsupportedInputError):
            probe_video(path, 12)

    def test_probe_validation(self):
        with self.assertRaises(ValueError):
            parse_probe("1,2,3")
        p = parse_probe("0,0,639,359")
        self.assertEqual(p.kind, "rect")
        from colorcheck.report import validate_probe
        with self.assertRaises(Exception):
            validate_probe(parse_probe("640,0"), 640, 360)

    def test_four_interpretations_share_one_decode(self):
        path = os.path.join(SAMPLE_DIR, "sample_709_tagged.mp4")
        info = probe_video(path, 0)
        y, cb, cr = decode_frame_raw(info)
        cb_u = upsample_plane(cb, 640, 360, "left")
        cr_u = upsample_plane(cr, 640, 360, "left")
        interps = build_all_interpretations(y, cb_u, cr_u)
        self.assertEqual(set(interps.keys()), set(PANEL_ORDER))
        # 同一像素四解释的输入 YUV 完全相同（同一份解码）
        for res in interps.values():
            self.assertEqual(res["rgb_uint8"].shape, (360, 640, 3))

    def test_unsupported_container(self):
        bad = os.path.join(self.tmp, "x.mkv")
        open(bad, "wb").write(b"")
        with self.assertRaises(UnsupportedInputError) as ctx:
            probe_video(bad, 0)
        self.assertIn("容器", str(ctx.exception))

    def test_unsupported_pix_fmt_message(self):
        # 用 ffmpeg 造一个 4:2:2 样片，错误信息必须具体
        src = os.path.join(self.tmp, "p422.mp4")
        subprocess.run(
            ["ffmpeg", "-v", "error", "-y", "-f", "lavfi",
             "-i", "color=c=blue:s=64x64", "-frames:v", "1",
             "-pix_fmt", "yuv422p", "-c:v", "libx264", "-qp", "0", src],
            check=True,
        )
        with self.assertRaises(UnsupportedInputError) as ctx:
            probe_video(src, 0)
        self.assertIn("4:2:0", str(ctx.exception))


if __name__ == "__main__":
    unittest.main(verbosity=2)
