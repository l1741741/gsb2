import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from lutproof.interp import apply_lut_rgb, chain_apply, coordinate_trace, sample_pixel  # noqa: E402
from lutproof.lut import identity_lut, channel_swap_lut, affine_lut  # noqa: E402


class TestInterpolation(unittest.TestCase):
    def test_identity_arbitrary_colors(self):
        lut = identity_lut(33)
        for x in (0.0, 0.001, 0.123456789, 0.5, 0.999, 1.0):
            tr = sample_pixel(x, x * 0.7, (x + 0.2) % 1.0, lut)
            self.assertLess(abs(tr.value_out[0] - x), 1e-12)
            self.assertLess(abs(tr.value_out[1] - x * 0.7), 1e-12)

    def test_grid_nodes_exact(self):
        lut = identity_lut(5)  # N-1=4，坐标精确
        for ib in range(5):
            for ig in range(5):
                for ir in range(5):
                    coord = lut.node_coord_norm(ir, ig, ib)
                    tr = sample_pixel(*coord, lut)
                    node = lut.node_output(ir, ig, ib)
                    self.assertLess(max(abs(a - b) for a, b in zip(tr.value_out, node)),
                                    1e-12)

    def test_edge_midpoint_is_linear_edge_interp(self):
        # 自定义表：R 通道沿 r 从 0 到 10，G/B 恒 0；N=2
        lut = affine_lut(2, fr=(10.0, 0.0), fg=(0.0, 0.0), fb=(0.0, 0.0))
        tr = sample_pixel(0.25, 0.0, 0.0, lut)  # 格坐标 u=0.25
        self.assertAlmostEqual(tr.value_out[0], 2.5, places=12)
        self.assertEqual(tr.coords[0].lower, 0)
        self.assertAlmostEqual(tr.coords[0].frac, 0.25, places=12)

    def test_outermost_layer_consistency(self):
        lut = identity_lut(4)
        for x in (0.0, 1.0):
            tr = sample_pixel(x, x, x, lut)
            # 最外层 u==N-1 时取下格 N-2、权重 1，等价于直接取最外层节点
            self.assertEqual(tr.coords[0].lower, 0 if x == 0.0 else lut.size - 2)
            self.assertEqual(tr.coords[0].frac, 0.0 if x == 0.0 else 1.0)
            self.assertAlmostEqual(tr.value_out[0], x, places=12)

    def test_oor_counts_and_modes(self):
        lut = identity_lut(2)
        rgb = [0.5, 0.5, 0.5, 1.2, 0.5, 0.5, 0.5, -0.2, 0.5]
        out, stats = apply_lut_rgb(rgb, lut, "clamp")
        self.assertEqual(stats["oor_pixels"], 2)
        self.assertEqual(stats["oor_channel_hits"], 2)
        self.assertAlmostEqual(out[3], 1.0)   # 1.2 clamp
        self.assertAlmostEqual(out[7], 0.0)    # -0.2 clamp
        out_m, _ = apply_lut_rgb(rgb, lut, "mirror")
        self.assertAlmostEqual(out_m[3], 0.8, places=12)
        self.assertAlmostEqual(out_m[7], 0.2, places=12)
        out_r, _ = apply_lut_rgb(rgb, lut, "repeat")
        self.assertAlmostEqual(out_r[3], 0.2, places=12)
        self.assertAlmostEqual(out_r[7], 0.8, places=12)

    def test_coordinate_trace_rejects_bad_mode(self):
        with self.assertRaises(ValueError):
            coordinate_trace(0.5, 0.0, 1.0, 3, mode="bogus")

    def test_chain_order_non_commutative(self):
        warm = affine_lut(2, fr=(0.9, 0.05), fg=(0.95, 0.0), fb=(0.85, 0.02),
                          title="warm")
        swap = channel_swap_lut(2)
        x = [0.25, 0.5, 0.75]
        ab, _ = chain_apply(x, [warm, swap])
        ba, _ = chain_apply(x, [swap, warm])
        # AB = swap(warm(x)) = (0.85*b+0.02, 0.95g, 0.9r+0.05)
        self.assertAlmostEqual(ab[0], 0.85 * 0.75 + 0.02, places=12)
        self.assertAlmostEqual(ab[2], 0.9 * 0.25 + 0.05, places=12)
        # BA = warm(swap(x)) = warm((b,g,r))
        self.assertAlmostEqual(ba[0], 0.9 * 0.75 + 0.05, places=12)
        self.assertNotAlmostEqual(ab[0], ba[0], places=3)

    def test_batch_does_not_mutate_input(self):
        lut = identity_lut(3)
        rgb = [0.1, 0.2, 0.3]
        _out, _ = apply_lut_rgb(rgb, lut)
        self.assertEqual(rgb, [0.1, 0.2, 0.3])


if __name__ == "__main__":
    unittest.main()
