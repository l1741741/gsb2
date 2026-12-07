"""合成核心测试：直接采样支持、逐轴独立统计、分歧、ROI 规则。"""

import unittest

from micro_synth import geometry, synthesis
from micro_synth.synthesis import (
    FILL_DIRECT,
    FILL_EDGE,
    FILL_H_INTERP,
    FILL_V_INTERP,
)


def _flat(H, W, v):
    return [[v] * W for _ in range(H)]


def _records(specs, H=8, W=10):
    """specs: [(name, dx, dy, image, roi?)] → ImageRecord 列表。"""
    recs = []
    for i, spec in enumerate(specs):
        name, dx, dy, img = spec[0], spec[1], spec[2], spec[3]
        roi = geometry.normalize_roi(spec[4] if len(spec) > 4 else None, H, W)
        qx, qy = geometry.quantize_half_grid(dx, dy)
        recs.append(synthesis.ImageRecord(
            index=i, name=name, path=f"{name}.png", dx=dx, dy=dy,
            qx=qx, qy=qy, roi=roi, image=img))
    return recs


class TestDirectSampling(unittest.TestCase):
    def test_four_phases_cover_every_output_cell_once(self):
        H, W = 6, 8
        specs = [(n, dx, dy, _flat(H, W, 100)) for (n, dx, dy) in [
            ("a", 0.0, 0.0), ("b", 0.5, 0.0),
            ("c", 0.0, 0.5), ("d", 0.5, 0.5)]]
        recs = _records(specs, H, W)
        acc = synthesis.accumulate(recs, H, W, threshold=20, policy="downweight")
        OH, OW = 2 * H, 2 * W
        for R in range(OH):
            for C in range(OW):
                self.assertEqual(acc.support2d[R][C], 1, f"cell {R},{C}")
        self.assertEqual(acc.support_h[0][0], 2)   # qx=0 与 qx=1 各一图
        self.assertEqual(acc.support_v[0][0], 2)

    def test_same_x_shift_does_not_add_vertical_support(self):
        """要求 4：水平偏移相同的输入，不得被记为在竖直方向增加直接采样。"""
        H, W = 6, 8
        # 两张图都是 qx=1/qy=0：水平相位只有一种，竖直相位只有一种
        specs = [
            ("a", 0.5, 0.0, _flat(H, W, 50)),
            ("b", 0.5, 0.0, _flat(H, W, 50)),
        ]
        recs = _records(specs, H, W)
        acc = synthesis.accumulate(recs, H, W, threshold=20, policy="downweight")
        OH, OW = 2 * H, 2 * W
        for R in range(OH):
            for C in range(OW):
                # 同格同相位 → 二维支持数为 2（两张图都投到这里）
                if C % 2 == 1 and R % 2 == 0:
                    self.assertEqual(acc.support2d[R][C], 2)
                    self.assertEqual(acc.support_h[R][C], 2)
                    self.assertEqual(acc.support_v[R][C], 2)
                else:
                    # 奇行无任何图做 y 命中 → 竖直支持必须为 0
                    self.assertEqual(acc.support2d[R][C], 0)
                    if R % 2 == 1:
                        self.assertEqual(acc.support_v[R][C], 0,
                                         "相同水平偏移被误记为竖直支持")
                    if C % 2 == 0:
                        self.assertEqual(acc.support_h[R][C], 0)

    def test_axis_support_is_independent(self):
        """仅缺竖直相位时：水平/竖直支持按各自相位独立计数。

        两张图 qx=0/1、qy 都为 0：
        - 每个输出列只有 1 张图的 x 相位匹配 → support_h 恒为 1；
        - 偶 R 行两张图 y 相位都匹配 → support_v=2，奇 R 行无匹配 → 0。
        """
        H, W = 6, 8
        specs = [
            ("a", 0.0, 0.0, _flat(H, W, 50)),
            ("b", 0.5, 0.0, _flat(H, W, 50)),
        ]
        recs = _records(specs, H, W)
        acc = synthesis.accumulate(recs, H, W, threshold=20, policy="downweight")
        for R in range(2 * H):
            for C in range(2 * W):
                self.assertEqual(acc.support_h[R][C], 1)
                self.assertEqual(acc.support_v[R][C],
                                 2 if R % 2 == 0 else 0)

    def test_roi_excludes_pixels_instead_of_black_samples(self):
        """要求 3：ROI 外像素不参与累积，不能被当成黑色样本。"""
        H, W = 4, 5
        bright = _flat(H, W, 200)
        roi = {"r0": 1, "r1": H, "c0": 1, "c1": W}
        recs = _records([("a", 0.0, 0.0, bright, roi)], H, W)
        acc = synthesis.accumulate(recs, H, W, threshold=20, policy="downweight")
        # ROI 内首相位只覆盖偶 R 偶 C；ROI 外的 (0,*) 与 (*,0) 输出格必须空
        self.assertEqual(acc.support2d[0][0], 0)
        self.assertEqual(acc.support2d[0][2], 0)
        self.assertEqual(acc.support2d[2][0], 0)
        self.assertEqual(acc.support2d[2][2], 1)  # 对应输入 (1,1)，ROI 内
        # 统计计数自洽
        self.assertEqual(recs[0].roi_pixels, (H - 1) * (W - 1))
        self.assertEqual(recs[0].samples_used, (H - 1) * (W - 1))
        grid = synthesis.fill_interpolation(acc)
        # 借值得到的格子不得为 0（若误把 ROI 外当黑样本，这里会被拉低）
        self.assertGreater(grid[0][0], 150)

    def test_off_frame_samples_counted_not_crashed(self):
        H, W = 4, 4
        specs = [
            ("a", 0.0, 0.0, _flat(H, W, 70)),
            # 负半像素位移：部分像素投到输出框外
            ("b", -0.5, -0.5, _flat(H, W, 70)),
        ]
        recs = _records(specs, H, W)
        acc = synthesis.accumulate(recs, H, W, threshold=20, policy="downweight")
        self.assertGreater(recs[1].samples_off_frame, 0)
        self.assertEqual(recs[1].samples_used + recs[1].samples_off_frame,
                         recs[1].roi_pixels)
        # 精确空洞集合：
        # 图 a 覆盖偶 R 偶 C；图 b(-0.5,-0.5) 覆盖奇 R、奇 C，且
        # R,C ∈ [1, OH-2]（最底行/最右列无任何图）。
        OH, OW = 2 * H, 2 * W
        expected_uncovered = set()
        for R in range(OH):
            for C in range(OW):
                a_hit = (R % 2 == 0 and C % 2 == 0)
                b_hit = (R % 2 == 1 and C % 2 == 1
                         and 1 <= R <= OH - 2 and 1 <= C <= OW - 2)
                if not (a_hit or b_hit):
                    expected_uncovered.add((R, C))
        uncovered = {(R, C) for R in range(OH) for C in range(OW)
                     if acc.support2d[R][C] == 0}
        self.assertTrue(uncovered)
        self.assertEqual(uncovered, expected_uncovered)
        # 借值层必须把全部空洞填满，且常值场下填值与原值一致
        grid = synthesis.fill_interpolation(acc)
        self.assertTrue(all(v is not None for row in grid for v in row))
        self.assertTrue(all(abs(v - 70.0) < 1e-9
                            for row in grid for v in row))


class TestDisagreement(unittest.TestCase):
    def _two_image_job(self, v_a, v_b, threshold=20):
        H, W = 4, 4
        recs = _records([
            ("a", 0.0, 0.0, _flat(H, W, v_a)),
            ("b", 0.0, 0.0, _flat(H, W, v_b)),  # 同相位 → 同格双样本
        ], H, W)
        return synthesis.accumulate(recs, H, W, threshold=threshold,
                                    policy="downweight"), recs

    def test_agreement_below_threshold_no_report(self):
        acc, _ = self._two_image_job(100, 110, threshold=20)
        self.assertEqual(acc.disagreements, [])
        self.assertEqual(len(acc.suspect_cells), 0)

    def test_disagreement_reported_with_locations_and_images(self):
        acc, recs = self._two_image_job(100, 180, threshold=20)
        self.assertEqual(len(acc.disagreements), 16)  # 偶 R 偶 C 共 4x4 格
        d = acc.disagreements[0]
        self.assertEqual({d.image_a, d.image_b}, {"a", "b"})
        self.assertEqual(d.diff, 80)
        self.assertEqual(d.threshold, 20)
        self.assertIn((d.R, d.C), acc.suspect_cells)
        # 逐图统计：两张图各自卷入 16 个分歧格
        self.assertEqual(recs[0].disagreement_hits, 16)
        self.assertEqual(recs[1].disagreement_hits, 16)

    def test_downweight_pulls_toward_neutral_sample(self):
        # 三图：两图一致=100，一图错误=200；降权后均值应明显靠近 100
        H, W = 4, 4
        recs = _records([
            ("a", 0.0, 0.0, _flat(H, W, 100)),
            ("b", 0.0, 0.0, _flat(H, W, 100)),
            ("bad", 0.0, 0.0, _flat(H, W, 200)),
        ], H, W)
        acc = synthesis.accumulate(recs, H, W, threshold=20, policy="downweight")
        grid = synthesis.fill_interpolation(acc)
        # bad 权重折半：(100*1 + 100*1 + 200*0.5) / 2.5 = 120
        self.assertAlmostEqual(grid[0][0], 120.0)
        # 对照：mark_only 不降权，为普通均值
        recs2 = _records([
            ("a", 0.0, 0.0, _flat(H, W, 100)),
            ("b", 0.0, 0.0, _flat(H, W, 100)),
            ("bad", 0.0, 0.0, _flat(H, W, 200)),
        ], H, W)
        acc2 = synthesis.accumulate(recs2, H, W, threshold=20, policy="mark_only")
        grid2 = synthesis.fill_interpolation(acc2)
        self.assertAlmostEqual(grid2[0][0], 400 / 3)
        self.assertEqual(len(acc2.suspect_cells), len(acc.suspect_cells))

    def test_invalid_policy_rejected(self):
        recs = _records([("a", 0.0, 0.0, _flat(2, 2, 0))], 2, 2)
        with self.assertRaises(ValueError):
            synthesis.accumulate(recs, 2, 2, threshold=1, policy="nope")


class TestInterpolationFlags(unittest.TestCase):
    def test_missing_v_phase_marks_odd_rows_interpolated(self):
        H, W = 5, 6
        # 只有 dy=0 的两张图（qx=0/1），奇 R 行无直接样本
        recs = _records([
            ("a", 0.0, 0.0, _flat(H, W, 80)),
            ("b", 0.5, 0.0, _flat(H, W, 80)),
        ], H, W)
        acc = synthesis.accumulate(recs, H, W, threshold=20, policy="downweight")
        grid = synthesis.fill_interpolation(acc)
        for R in range(2 * H):
            for C in range(2 * W):
                if R % 2 == 0:
                    self.assertEqual(acc.fill_flags[R][C], FILL_DIRECT)
                else:
                    self.assertIn(acc.fill_flags[R][C],
                                  (FILL_H_INTERP, FILL_V_INTERP, FILL_EDGE))
                    self.assertEqual(acc.support2d[R][C], 0)
        # 常值场下借值结果必须仍为 80，且无空洞
        for row in grid:
            for v in row:
                self.assertAlmostEqual(v, 80.0)

    def test_ramp_h_interpolation_is_linear(self):
        H, W = 3, 5
        # 首相位横向斜坡：偶 C 直接采样，奇 C 必须为左右均值
        ramp = [[c * 10 for c in range(W)] for _ in range(H)]
        recs = _records([("a", 0.0, 0.0, ramp)], H, W)
        acc = synthesis.accumulate(recs, H, W, threshold=20, policy="downweight")
        grid = synthesis.fill_interpolation(acc)
        for R in range(0, 2 * H, 2):
            for C in range(1, 2 * W - 1, 2):
                self.assertEqual(acc.fill_flags[R][C], FILL_H_INTERP)
                self.assertAlmostEqual(grid[R][C],
                                       (grid[R][C - 1] + grid[R][C + 1]) / 2)
            # 行尾外侧无样本 → 边缘夹持
            self.assertEqual(acc.fill_flags[R][2 * W - 1], FILL_EDGE)

    def test_bilinear_reference_matches_manual_calc(self):
        img = [[0, 100], [0, 100]]
        out = synthesis.bilinear_upscale2x(img)
        # (R=1,C=1) 中心 (0.5,0.5)：四个角各 1/4 → 50
        self.assertAlmostEqual(out[1][1], 50.0)
        # 角点直接取原值
        self.assertAlmostEqual(out[0][0], 0.0)
        self.assertAlmostEqual(out[3][3], 100.0)


if __name__ == "__main__":
    unittest.main()
