"""几何约定与 PNG 编解码测试（纯标准库 unittest）。"""

import os
import tempfile
import unittest

from micro_synth import geometry, pngio


class TestGeometry(unittest.TestCase):
    def test_quantize_half_grid(self):
        self.assertEqual(geometry.quantize_half_grid(0.0, 0.5), (0, 1))
        self.assertEqual(geometry.quantize_half_grid(0.5, 0.5), (1, 1))
        self.assertEqual(geometry.quantize_half_grid(-0.5, 1.0), (-1, 2))
        # 公差内的浮点噪声应被吸收
        self.assertEqual(geometry.quantize_half_grid(0.5 + 1e-9, 0.0), (1, 0))

    def test_quantize_rejects_unaligned_shift(self):
        with self.assertRaises(ValueError):
            geometry.quantize_half_grid(0.3, 0.0)
        with self.assertRaises(ValueError):
            geometry.quantize_half_grid(0.0, 0.5 + 1e-3)

    def test_output_index_and_center_roundtrip(self):
        # 输入 (r,c) + 相位 (qx,qy) → 输出 (R,C)，输出中心反推场景坐标
        qx, qy = geometry.quantize_half_grid(0.5, 0.0)
        R, C = geometry.output_index(r=3, c=2, qx=qx, qy=qy)
        self.assertEqual((R, C), (6, 5))
        x, y = geometry.output_center_xy(R, C)
        self.assertAlmostEqual(x, 2.5)  # c + dx = 2 + 0.5
        self.assertAlmostEqual(y, 3.0)  # r + dy = 3 + 0

    def test_output_origin_fixed_to_first_frame(self):
        # 输出 (0,0) 中心必须固定为场景原点（首图 (0,0) 中心）
        x, y = geometry.output_center_xy(0, 0)
        self.assertEqual((x, y), (0.0, 0.0))

    def test_roi_normalize_and_half_open(self):
        roi = geometry.normalize_roi({"r0": 1, "r1": 4, "c0": 2, "c1": 5}, 8, 9)
        self.assertTrue(geometry.in_roi(3, 4, roi))
        self.assertFalse(geometry.in_roi(4, 4, roi))   # r1 为开区间端
        self.assertFalse(geometry.in_roi(3, 5, roi))   # c1 为开区间端
        default = geometry.normalize_roi(None, 8, 9)
        self.assertEqual(default, {"r0": 0, "r1": 8, "c0": 0, "c1": 9})

    def test_roi_rejects_invalid(self):
        with self.assertRaises(ValueError):
            geometry.normalize_roi({"r0": 5, "r1": 5, "c0": 0, "c1": 9}, 8, 9)
        with self.assertRaises(ValueError):
            geometry.normalize_roi({"r0": 0, "r1": 9, "c0": 0, "c1": 9}, 8, 9)
        with self.assertRaises(ValueError):
            geometry.normalize_roi({"r0": -1, "r1": 8, "c0": 0, "c1": 9}, 8, 9)


class TestPngRoundtrip(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()

    def test_gray_roundtrip_with_filters(self):
        # 构造带渐变与突变的图，覆盖滤波还原路径
        img = [
            [((r * 17 + c * 31) % 256) for c in range(13)]
            for r in range(7)
        ]
        path = os.path.join(self.tmp, "g.png")
        pngio.write_gray_png(path, img)
        back, h, w = pngio.read_png(path)
        self.assertEqual((h, w), (7, 13))
        self.assertEqual(back, img)
        self.assertFalse(pngio.is_rgb(back))

    def test_rgb_roundtrip(self):
        img = [[(c * 10, r * 20, (r + c) * 5) for c in range(9)] for r in range(5)]
        # 夹取到 255 内
        img = [[tuple(min(255, v) for v in px) for px in row] for row in img]
        path = os.path.join(self.tmp, "c.png")
        pngio.write_rgb_png(path, img)
        back, h, w = pngio.read_png(path)
        self.assertEqual((h, w), (5, 9))
        self.assertTrue(pngio.is_rgb(back))
        self.assertEqual(back, img)

    def test_clamp_on_write(self):
        path = os.path.join(self.tmp, "clamp.png")
        pngio.write_gray_png(path, [[-10, 255.4, 127.5]])
        back, _h, _w = pngio.read_png(path)
        self.assertEqual(back[0], [0, 255, 128])

    def test_rejects_non_png(self):
        path = os.path.join(self.tmp, "x.png")
        with open(path, "wb") as fh:
            fh.write(b"not a png at all")
        with self.assertRaises(pngio.PngError):
            pngio.read_png(path)


if __name__ == "__main__":
    unittest.main()
