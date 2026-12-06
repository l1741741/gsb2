import _bootstrap  # noqa: F401  必须先于 ledwall 导入
"""几何映射测试：正反映射互逆、扫描/首像素/旋转的已知值。"""

import unittest

from ledwall.geometry import (
    GeometryError,
    PanelGeometry,
    footprint_size,
    native_to_wall_local,
    normalize_rotation,
    wall_local_to_native,
)


class RotationTest(unittest.TestCase):
    def test_normalize(self):
        self.assertEqual(normalize_rotation(360), 0)
        self.assertEqual(normalize_rotation(-90), 270)
        with self.assertRaises(GeometryError):
            normalize_rotation(45)
        with self.assertRaises(GeometryError):
            normalize_rotation("90")

    def test_footprint(self):
        self.assertEqual(footprint_size(16, 8, 0), (16, 8))
        self.assertEqual(footprint_size(16, 8, 90), (8, 16))
        self.assertEqual(footprint_size(16, 8, 180), (16, 8))
        self.assertEqual(footprint_size(16, 8, 270), (8, 16))


class NativeWallRoundTripTest(unittest.TestCase):
    def test_roundtrip_all_rotations(self):
        pw, ph = 16, 8
        for r in (0, 90, 180, 270):
            fw, fh = footprint_size(pw, ph, r)
            for u in range(pw):
                for v in range(ph):
                    lx, ly = native_to_wall_local(u, v, pw, ph, r)
                    self.assertTrue(0 <= lx < fw and 0 <= ly < fh)
                    u2, v2 = wall_local_to_native(lx, ly, pw, ph, r)
                    self.assertEqual((u, v), (u2, v2), f"r={r}")

    def test_known_corners(self):
        # 0 度：原生四角与足迹四角重合
        self.assertEqual(native_to_wall_local(0, 0, 16, 8, 0), (0, 0))
        self.assertEqual(native_to_wall_local(15, 7, 16, 8, 0), (15, 7))
        # 顺时针 90 度：原生左上角 -> 足迹左下角
        self.assertEqual(native_to_wall_local(0, 0, 16, 8, 90), (7, 0))
        self.assertEqual(native_to_wall_local(15, 7, 16, 8, 90), (0, 15))
        # 180 度：原生左上角 -> 足迹右下角
        self.assertEqual(native_to_wall_local(0, 0, 16, 8, 180), (15, 7))
        # 270 度
        self.assertEqual(native_to_wall_local(0, 0, 16, 8, 270), (0, 15))
        self.assertEqual(native_to_wall_local(15, 7, 16, 8, 270), (7, 0))


class PixelOrderTest(unittest.TestCase):
    def test_raster_top_left(self):
        g = PanelGeometry(4, 2, 0, "top-left", "raster")
        order = list(g.pixel_order())
        self.assertEqual(len(order), 8)
        # k, lx, ly, u, v
        self.assertEqual(order[0][:3], (0, 0, 0))
        self.assertEqual(order[3][:3], (3, 3, 0))
        self.assertEqual(order[4][:3], (4, 0, 1))
        self.assertEqual(order[7][:3], (7, 3, 1))
        # 无旋转时原生坐标等于足迹坐标
        self.assertEqual(order[0][3:], (0, 0))

    def test_raster_bottom_right(self):
        g = PanelGeometry(4, 2, 0, "bottom-right", "raster")
        order = list(g.pixel_order())
        self.assertEqual(order[0][:3], (0, 3, 1))
        self.assertEqual(order[3][:3], (3, 0, 1))
        self.assertEqual(order[4][:3], (4, 3, 0))

    def test_serpentine_top_left(self):
        g = PanelGeometry(4, 3, 0, "top-left", "serpentine")
        order = list(g.pixel_order())
        # 第一行左->右
        self.assertEqual([t[1] for t in order[:4]], [0, 1, 2, 3])
        # 第二行掉头：右->左
        self.assertEqual([t[1] for t in order[4:8]], [3, 2, 1, 0])
        # 第三行恢复
        self.assertEqual([t[1] for t in order[8:12]], [0, 1, 2, 3])
        self.assertEqual([t[2] for t in order[4:8]], [1, 1, 1, 1])

    def test_serpentine_with_rotation90(self):
        g = PanelGeometry(16, 8, 90, "top-right", "serpentine")
        order = list(g.pixel_order())
        self.assertEqual(len(order), 128)
        # 首像素 top-right：第一行从足迹右上角出发
        self.assertEqual(order[0][1:3], (7, 0))
        # 蛇形第二行从左侧出发
        self.assertEqual(order[8][1:3], (0, 1))
        # 每个足迹坐标恰好出现一次（双射）
        cells = {(lx, ly) for _, lx, ly, _, _ in order}
        self.assertEqual(len(cells), 128)

    def test_index_inverse(self):
        for rotation in (0, 90, 180, 270):
            for scan in ("raster", "serpentine"):
                for first in ("top-left", "top-right", "bottom-left", "bottom-right"):
                    g = PanelGeometry(16, 8, rotation, first, scan)
                    for k, lx, ly, u, v in g.pixel_order():
                        self.assertEqual(g.index_at_wall_local(lx, ly), k)
                        # 逆映射也一致
                        self.assertEqual(
                            wall_local_to_native(lx, ly, 16, 8, rotation), (u, v)
                        )

    def test_index_out_of_range(self):
        g = PanelGeometry(4, 2, 0, "top-left", "raster")
        with self.assertRaises(GeometryError):
            g.index_at_wall_local(4, 0)


if __name__ == "__main__":
    unittest.main()
