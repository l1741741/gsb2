"""夹具与端到端验收测试（要求 5）。

用已知细条位置核对：
- full：四相位下合成图逐格等于真值，细条精确落在已知输出列/行；
- missing_v：缺竖直相位时奇行被打插值标记，直接采样格仍等于真值；
- local_error：错误补丁被定位到具体图与输出格，存疑标记与降权生效；
- ROI：ROI 外不以黑色样本参与（合成夹具内置 ROI 变体）。
"""

import json
import os
import tempfile
import unittest

from micro_synth import cli, pngio, synthesis
from micro_synth.fixtures import builder
from micro_synth.synthesis import FILL_DIRECT, FILL_H_INTERP, FILL_V_INTERP, FILL_EDGE


def _run_variant(variant, tmp):
    jobs = cli.make_fixtures(tmp, height=12, width=16)
    job_path = next(p for p in jobs if p.endswith(f"job_{variant}.json"))
    stats = cli.run_job(job_path, os.path.join(tmp, f"out_{variant}"))
    with open(job_path, encoding="utf-8") as fh:
        job = json.load(fh)
    return job, stats


class TestGroundTruthAndSampling(unittest.TestCase):
    def test_thin_bars_at_known_positions(self):
        H, W = 12, 16
        truth, OH, OW = builder.ground_truth_2x(H, W)
        # 竖直细条：C=6 整列等于条亮度，相邻列为背景
        self.assertTrue(all(truth[R][6] == builder.GROUND_BAR for R in range(OH)))
        self.assertEqual(truth[OH // 2][5], builder.GROUND_BG)
        self.assertEqual(truth[OH // 2][7], builder.GROUND_BG)
        # 水平细条：R=5 整行（与竖直条交叉处取较高亮度，故用 >= 断言）
        self.assertTrue(all(truth[5][C] >= builder.GROUND_HBAR for C in range(OW)))
        # 非交叉点恰好等于水平条亮度
        self.assertEqual(truth[5][0], builder.GROUND_HBAR)

    def test_point_sampling_phase_identity(self):
        H, W = 12, 16
        truth, _, _ = builder.ground_truth_2x(H, W)
        for name, dx, dy in builder.PHASES:
            img = builder.sample_input(truth, H, W, dx, dy)
            qx, qy = int(2 * dx), int(2 * dy)
            for r in range(H):
                for c in range(W):
                    self.assertEqual(img[r][c], truth[2 * r + qy][2 * c + qx])

    def test_half_pixel_phase_resolves_thin_bar(self):
        """单相位点采样会漏掉细条，四相位联合才能把细条恢复出来。"""
        H, W = 12, 16
        truth, OH, OW = builder.ground_truth_2x(H, W)
        p00 = builder.sample_input(truth, H, W, 0.0, 0.0)
        # 细条在奇数列 C=6? 不，C=6 为偶数；改用 p10 输入验证相位作用：
        # p00 输入只看偶 C，奇数列细条（C=15）在 p00 中完全不可见
        col15_seen = any(p00[r][7] == builder.GROUND_BAR for r in range(H))
        self.assertFalse(col15_seen, "奇数列细条不应出现在 qx=0 输入中")
        p10 = builder.sample_input(truth, H, W, 0.5, 0.0)
        self.assertTrue(any(p10[r][7] == builder.GROUND_BAR for r in range(H)))


class TestFullVariant(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.job, self.stats = _run_variant("full", self.tmp)
        self.truth, OH, OW = builder.ground_truth_2x(12, 16)
        comp, h, w = pngio.read_png(os.path.join(self.tmp, "out_full",
                                                  "fixture_full_composite_2x.png"))
        self.comp, self.OH, self.OW = comp, h, w

    def test_exact_recovery_cell_by_cell(self):
        self.assertEqual((self.OH, self.OW), (24, 32))
        for R in range(self.OH):
            for C in range(self.OW):
                self.assertEqual(self.comp[R][C], self.truth[R][C],
                                 f"输出格 {R},{C} 未恢复真值")

    def test_every_cell_directly_sampled(self):
        self.assertEqual(self.stats["coverage"]["direct_sampled_cells"],
                         self.OH * self.OW)
        self.assertEqual(self.stats["coverage"]["interpolated_or_clamped_cells"], 0)
        self.assertEqual(self.stats["coverage"]["suspect_cells"], 0)

    def test_thin_bar_profile_values(self):
        # 穿过竖直细条 C=6 的剖线：该列全为条亮度，两侧回到背景/水平条
        import csv
        with open(os.path.join(self.tmp, "out_full",
                               "fixture_full_profiles.csv"), encoding="utf-8") as fh:
            rows = [r for r in csv.DictReader(fh) if r["profile"] == "through_vbar"]
        bar_rows = [r for r in rows if int(r["fixed_index"]) == 6]
        self.assertEqual(len(bar_rows), self.OH)
        self.assertTrue(all(float(r["composite_value"]) == builder.GROUND_BAR
                            for r in bar_rows))
        self.assertTrue(all(r["fill_flag"] == "direct" for r in bar_rows))

    def test_duplicate_same_phase_doubles_support(self):
        # full 含重复 p00：偶 R 偶 C 的二维支持数为 2，其余为 1
        self.assertEqual(self.stats["per_image"][0]["samples_used"], 12 * 16)
        # 从 support CSV 抽查
        import csv
        with open(os.path.join(self.tmp, "out_full",
                               "fixture_full_support_counts.csv"), encoding="utf-8") as fh:
            rows = list(csv.DictReader(fh))
        cell = {(int(r["output_row"]), int(r["output_col"])): r for r in rows}
        self.assertEqual(int(cell[(0, 0)]["support_2d"]), 2)
        self.assertEqual(int(cell[(1, 1)]["support_2d"]), 1)


class TestMissingVVariant(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.job, self.stats = _run_variant("missing_v", self.tmp)
        self.truth, self.OH, self.OW = builder.ground_truth_2x(12, 16)

    def test_odd_rows_marked_interpolated_even_rows_direct(self):
        import csv
        with open(os.path.join(self.tmp, "out_missing_v",
                               "fixture_missing_v_support_counts.csv"),
                  encoding="utf-8") as fh:
            rows = list(csv.DictReader(fh))
        for r in rows:
            R = int(r["output_row"])
            if R % 2 == 0 and r["fill_flag"] == "direct":
                self.assertEqual(int(r["support_v_axis"]), 2)
            if R % 2 == 1:
                self.assertEqual(int(r["support_v_axis"]), 0)
                self.assertIn(r["fill_flag"],
                              ("h_interpolation", "v_interpolation", "edge_clamp"))
        # 至少存在竖直插值格（整行为空的那些行需要列向借值）
        flags = {r["fill_flag"] for r in rows}
        self.assertIn("v_interpolation", flags)

    def test_direct_cells_still_equal_truth(self):
        comp, _, _ = pngio.read_png(os.path.join(
            self.tmp, "out_missing_v",
            "fixture_missing_v_composite_2x.png"))
        import csv
        with open(os.path.join(self.tmp, "out_missing_v",
                               "fixture_missing_v_support_counts.csv"),
                  encoding="utf-8") as fh:
            for r in csv.DictReader(fh):
                if r["fill_flag"] == "direct":
                    R, C = int(r["output_row"]), int(r["output_col"])
                    self.assertEqual(comp[R][C], self.truth[R][C])

    def test_roi_border_not_treated_as_black(self):
        # ROI 从 (1,1) 开始：左上角输出格无直接样本，借值不得出现黑样本 0
        comp, _, _ = pngio.read_png(os.path.join(
            self.tmp, "out_missing_v",
            "fixture_missing_v_composite_2x.png"))
        self.assertGreater(comp[0][0], builder.GROUND_BG - 2)


class TestLocalErrorVariant(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.job, self.stats = _run_variant("local_error", self.tmp)

    def test_disagreement_localized_to_patch_and_image(self):
        note = self.job["fixture_note"]
        patch = note["error_patch_output_cells"]
        # 报告中的每一处都必须落在补丁内，且涉及被改坏的图
        with open(os.path.join(self.tmp, "out_local_error",
                               "fixture_local_error_disagreements.txt"),
                  encoding="utf-8") as fh:
            text = fh.read()
        self.assertIn(note["corrupt_image"], text)
        import csv
        with open(os.path.join(self.tmp, "out_local_error",
                               "fixture_local_error_support_counts.csv"),
                  encoding="utf-8") as fh:
            rows = list(csv.DictReader(fh))
        suspect = {(int(r["output_row"]), int(r["output_col"]))
                   for r in rows if r["is_suspect"] == "1"}
        for (R, C) in suspect:
            self.assertTrue(patch["r0"] <= R < patch["r1"]
                            and patch["c0"] <= C < patch["c1"],
                            f"存疑格 {R},{C} 超出错误补丁范围")
        # 补丁内 p00 偶偶格（6 个：r=10, c=10/12... 实际 3x2=6）应全部存疑
        expected = {(R, C) for R in range(patch["r0"], patch["r1"])
                    for C in range(patch["c0"], patch["c1"])
                    if R % 2 == 0 and C % 2 == 0}
        self.assertTrue(expected and expected.issubset(suspect))

    def test_coverage_png_marks_suspect_red(self):
        from micro_synth.report import COVERAGE_LEGEND
        cov, _, _ = pngio.read_png(os.path.join(
            self.tmp, "out_local_error", "fixture_local_error_coverage.png"))
        patch = self.job["fixture_note"]["error_patch_output_cells"]
        red = COVERAGE_LEGEND["suspect"]
        found = False
        for R in range(patch["r0"], patch["r1"]):
            for C in range(patch["c0"], patch["c1"]):
                if cov[R][C] == red:
                    found = True
        self.assertTrue(found, "覆盖图未用红色标记存疑格")

    def test_unpatched_cells_still_exact(self):
        truth, OH, OW = builder.ground_truth_2x(12, 16)
        comp, _, _ = pngio.read_png(os.path.join(
            self.tmp, "out_local_error",
            "fixture_local_error_composite_2x.png"))
        patch = self.job["fixture_note"]["error_patch_output_cells"]
        for R in range(OH):
            for C in range(OW):
                inside = (patch["r0"] <= R < patch["r1"]
                          and patch["c0"] <= C < patch["c1"])
                if not inside:
                    self.assertEqual(comp[R][C], truth[R][C],
                                     f"补丁外 {R},{C} 被污染")

    def test_usage_stats_name_corrupt_image(self):
        per = {e["name"]: e for e in self.stats["per_image"]}
        self.assertGreater(per[self.job["fixture_note"]["corrupt_image"]]
                           ["disagreement_hits"], 0)
        # 未改坏的图分歧计数为 0
        self.assertEqual(per["p10"]["disagreement_hits"], 0)


if __name__ == "__main__":
    unittest.main()
