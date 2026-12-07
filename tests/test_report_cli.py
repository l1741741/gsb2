"""报告导出、剖线与作业配置校验测试。"""

import csv
import json
import os
import tempfile
import unittest

from micro_synth import cli, geometry, pngio, report, synthesis
from micro_synth.synthesis import FILL_DIRECT, FILL_H_INTERP


def _write_job(tmp, H=6, W=8, extra=None):
    images = []
    for name, dx, dy in [("a", 0.0, 0.0), ("b", 0.5, 0.0),
                         ("c", 0.0, 0.5), ("d", 0.5, 0.5)]:
        img = [[(r * 23 + c * 17) % 256 for c in range(W)] for r in range(H)]
        path = os.path.join(tmp, f"{name}.png")
        pngio.write_gray_png(path, img)
        images.append({"name": name, "path": path, "dx": dx, "dy": dy})
    job = {"name": "t", "threshold": 25, "policy": "mark_only",
           "images": images, "profiles": [
               {"name": "row3", "axis": "row", "index": 3},
               {"name": "col5", "axis": "col", "index": 5}]}
    if extra:
        job.update(extra)
    path = os.path.join(tmp, "job.json")
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(job, fh)
    return path


class TestReportArtifacts(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.job_path = _write_job(self.tmp)
        self.out = os.path.join(self.tmp, "out")
        self.stats = cli.run_job(self.job_path, self.out)

    def test_all_artifacts_written(self):
        expected = [
            "t_composite_2x.png", "t_reference_bilinear_2x.png",
            "t_coverage.png", "t_support_counts.csv", "t_usage_stats.json",
            "t_disagreements.txt", "t_coverage_legend.txt", "t_profiles.csv",
        ]
        for name in expected:
            self.assertTrue(os.path.isfile(os.path.join(self.out, name)), name)

    def test_support_csv_schema_and_values(self):
        with open(os.path.join(self.out, "t_support_counts.csv"),
                  encoding="utf-8") as fh:
            rows = list(csv.DictReader(fh))
        self.assertEqual(len(rows), 12 * 16)
        self.assertEqual(rows[0]["fill_flag"], "direct")
        self.assertEqual(rows[0]["is_suspect"], "0")
        # 坐标列与几何约定一致
        first = rows[0]
        self.assertEqual((first["scene_x"], first["scene_y"]), ("0.0000", "0.0000"))

    def test_profiles_carry_both_values_and_flags(self):
        with open(os.path.join(self.out, "t_profiles.csv"),
                  encoding="utf-8") as fh:
            rows = list(csv.DictReader(fh))
        row3 = [r for r in rows if r["profile"] == "row3"]
        col5 = [r for r in rows if r["profile"] == "col5"]
        self.assertEqual(len(row3), 16)
        self.assertEqual(len(col5), 12)
        for r in row3:
            self.assertEqual(r["axis"], "row")
            self.assertTrue(r["composite_value"] and r["bilinear_reference_value"])
            self.assertIn(r["fill_flag"], {"direct", "h_interpolation",
                                           "v_interpolation", "edge_clamp",
                                           "no_sample"})

    def test_stats_json_roundtrip(self):
        with open(os.path.join(self.out, "t_usage_stats.json"),
                  encoding="utf-8") as fh:
            stats = json.load(fh)
        self.assertEqual(len(stats["per_image"]), 4)
        names = [e["name"] for e in stats["per_image"]]
        self.assertEqual(names, ["a", "b", "c", "d"])
        # 四相位每图 samples_used = H*W
        self.assertTrue(all(e["samples_used"] == 48 for e in stats["per_image"]))
        self.assertEqual(stats["coverage"]["direct_sampled_cells"], 12 * 16)
        self.assertEqual(stats["disagreement_policy"], "mark_only")

    def test_coverage_legend_documents_colors(self):
        with open(os.path.join(self.out, "t_coverage_legend.txt"),
                  encoding="utf-8") as fh:
            text = fh.read()
        self.assertIn("suspect", text)
        self.assertIn("direct_support_1", text)


class TestJobValidation(unittest.TestCase):
    def test_misaligned_shift_rejected(self):
        tmp = tempfile.mkdtemp()
        job_path = _write_job(tmp)
        with open(job_path, encoding="utf-8") as fh:
            job = json.load(fh)
        job["images"][1]["dx"] = 0.3
        with open(job_path, "w", encoding="utf-8") as fh:
            json.dump(job, fh)
        with self.assertRaises(ValueError):
            cli.run_job(job_path, os.path.join(tmp, "out"))

    def test_size_mismatch_rejected(self):
        tmp = tempfile.mkdtemp()
        job_path = _write_job(tmp)
        pngio.write_gray_png(os.path.join(tmp, "a.png"),
                             [[0] * 5 for _ in range(4)])  # 尺寸不同
        with self.assertRaises(ValueError):
            cli.run_job(job_path, os.path.join(tmp, "out"))

    def test_relative_paths_resolve_from_job_dir(self):
        # _write_job 已使用相对 cwd 无关的绝对路径；这里改造为相对路径作业
        tmp = tempfile.mkdtemp()
        H = W = 4
        for name in ["a", "b"]:
            pngio.write_gray_png(os.path.join(tmp, f"{name}.png"),
                                 [[50] * W for _ in range(H)])
        job = {"name": "rel", "images": [
            {"name": "a", "path": "a.png", "dx": 0.0, "dy": 0.0},
            {"name": "b", "path": "b.png", "dx": 0.5, "dy": 0.5}]}
        path = os.path.join(tmp, "job.json")
        with open(path, "w", encoding="utf-8") as fh:
            json.dump(job, fh)
        cwd = os.getcwd()
        try:
            os.chdir(tmp)  # 即使 cwd 不同，相对路径也应按作业目录解析
            stats = cli.run_job(path, os.path.join(tmp, "out"))
        finally:
            os.chdir(cwd)
        # 两图相位 (0,0) 与 (0.5,0.5) 各覆盖 1/4 输出格（各自 16 格）
        self.assertEqual(stats["coverage"]["direct_sampled_cells"], 32)


class TestDefaultProfiles(unittest.TestCase):
    def test_default_profiles_center_lines(self):
        profs = report.default_profiles(24, 32)
        self.assertEqual(profs, [
            {"name": "center_row", "axis": "row", "index": 12},
            {"name": "center_col", "axis": "col", "index": 16},
        ])

    def test_profile_out_of_range_rejected(self):
        H, W = 4, 4
        recs = [synthesis.ImageRecord(
            index=0, name="a", path="a", dx=0.0, dy=0.0, qx=0, qy=0,
            roi=geometry.normalize_roi(None, H, W),
            image=[[0] * W for _ in range(H)])]
        acc = synthesis.accumulate(recs, H, W, 20, "downweight")
        grid = synthesis.fill_interpolation(acc)
        ref = synthesis.bilinear_upscale2x(recs[0].image)
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(ValueError):
                report.write_profiles(
                    os.path.join(tmp, "p.csv"),
                    [{"name": "bad", "axis": "row", "index": 99}],
                    grid, ref, acc)


if __name__ == "__main__":
    unittest.main()
