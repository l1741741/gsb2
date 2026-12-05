"""命令行入口冒烟测试：走完整 argparse -> 补图 -> 全部产物落盘。"""
from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from fabric_repair.cli import main  # noqa: E402
from fabric_repair.imaging import load_rgb, save_mask, save_rgb  # noqa: E402


def tiny_scene(h=80, w=80):
    rng = np.random.default_rng(0)
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    q = xx * (-0.57) + yy * 0.82
    weave = np.sin(2 * np.pi * q / 7.0) * 10
    img = np.zeros((h, w, 3), np.float32)
    base = np.where((xx < w // 2)[..., None],
                    np.array([52, 66, 92], np.float32),
                    np.array([178, 162, 128], np.float32))
    img[:] = base + weave[..., None] + rng.normal(0, 1.0, (h, w, 3))
    return np.clip(img, 0, 255).astype(np.uint8)


class CliSmokeTests(unittest.TestCase):
    def test_repair_command_writes_all_artifacts(self):
        with tempfile.TemporaryDirectory() as td:
            td = Path(td)
            rgb = tiny_scene()
            save_rgb(td / "in.png", rgb)
            mask = np.zeros(rgb.shape[:2], bool)
            mask[30:34, 20:60] = True
            save_mask(td / "m.png", mask)
            out = td / "out" / "result.png"
            rc = main([
                "repair",
                "--image", str(td / "in.png"),
                "--mask", str(td / "m.png"),
                "--out", str(out),
                "--patch-size", "9",
                "--seed", "1",
            ])
            self.assertEqual(rc, 0)
            for name in ["result.png", "result_compare.png", "result_unfilled.png",
                         "result_report.json", "result_report.md", "result_annotated.png"]:
                self.assertTrue((td / "out" / name).exists(), f"缺少产物 {name}")
            result = load_rgb(out)
            self.assertTrue(np.array_equal(result[~mask], rgb[~mask]))
            report = json.loads((td / "out" / "result_report.json").read_text(encoding="utf-8"))
            self.assertEqual(report["totals"]["unfilled_pixels"], 0)
            self.assertGreaterEqual(len(report["components"]), 1)

    def test_batch_command(self):
        with tempfile.TemporaryDirectory() as td:
            td = Path(td)
            rgb = tiny_scene()
            save_rgb(td / "in.png", rgb)
            mask = np.zeros(rgb.shape[:2], bool)
            mask[10:70, 38:42] = True
            save_mask(td / "m.png", mask)
            jobs = {"jobs": [{"name": "j1", "image": "in.png", "mask": "m.png"}]}
            (td / "jobs.json").write_text(json.dumps(jobs), encoding="utf-8")
            outdir = td / "batch"
            rc = main(["batch", "--jobs", str(td / "jobs.json"), "--outdir", str(outdir)])
            self.assertEqual(rc, 0)
            self.assertTrue((outdir / "j1__result.png").exists())
            self.assertTrue((outdir / "batch_summary.json").exists())


if __name__ == "__main__":
    unittest.main(verbosity=2)
