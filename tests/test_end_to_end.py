"""端到端集成测试: 生成帧编号测试片 -> 计划 -> generate -> verify/check-video。

覆盖任务要求的关键链路:
- 停格 / 倒放 / 再次经过同一位置 (F5 四格复用, 含停格段与倒放段);
- 输出曲线空隙 (no_curve)、倒越源首 (before_start)、正越片尾 (after_end);
- 真实 VFR 帧表 (30/15/10 三段斜率) 下的落帧;
- VFR lossless 抽出帧与渲染母版逐像素一致 (exact 校验);
- CFR H.264 上烧录帧号 OCR + 条码识别与映射帧号一致;
- 映射核对视频可生成且帧数等于格子数。

需要本机 ffmpeg/ffprobe; 缺失时跳过。
"""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from contact_sheet.fixture import expected_vfr_pts, generate as generate_fixture  # noqa: E402
from contact_sheet.pngcodec import read_png  # noqa: E402

HAVE_FFMPEG = shutil.which("ffmpeg") and shutil.which("ffprobe")


@unittest.skipUnless(HAVE_FFMPEG, "需要本机 ffmpeg/ffprobe")
class EndToEndTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = Path(tempfile.mkdtemp(prefix="cs_e2e_", dir=os.environ.get("TMPDIR")))
        cls.fix = cls.tmp / "fixture"
        cls.manifest = generate_fixture(cls.fix, n=24)
        cls.plan = cls._build_plan()
        cls.plan_path = cls.tmp / "plan.json"
        cls.plan_path.write_text(json.dumps(cls.plan, ensure_ascii=False), encoding="utf-8")
        cls.out_vfr = cls.tmp / "out_vfr"
        cls.out_cfr = cls.tmp / "out_cfr"

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)

    @staticmethod
    def _build_plan():
        n = 24
        sections = [(0, 1), (8, 2), (16, 3)]
        pts = expected_vfr_pts(n, sections, 30)

        def mid(i):
            if i + 1 < n:
                end = pts[i + 1]
            else:
                slope_ticks = 3 if i >= 16 else 2 if i >= 8 else 1
                end = pts[i] + slope_ticks / 30.0
            return (pts[i] + end) / 2.0

        m2, m5, m10, m20 = mid(2), mid(5), mid(10), mid(20)
        return {
            "sheet": {"columns": 2, "cells_per_sheet": 6, "label_scale": 2,
                      "title": "E2E TEST SHEET"},
            "samples": [
                {"t": round(m2, 9)},          # 1 -> F2
                {"t": round(m10, 9)},          # 2 -> F10 (VFR 15fps 段)
                {"t": 1.2},                   # 3-5 停格 F5
                {"t": 1.6},
                {"t": 1.9},
                {"t": 2.21},                  # 6 -> F6
                {"t": 2.25},                  # 7 -> 倒放回 F5
                {"t": 2.5},                   # 8 -> 倒越过首帧: 缺失
                {"t": 3.2},                   # 9 -> 曲线空隙: 缺失
                {"t": 3.4},                   # 10 -> F20 (VFR 10fps 段起点)
                {"t": 3.5},                   # 11 -> F21
                {"t": 4.6},                   # 12 -> 越过片尾: 缺失
            ],
            "segments": [
                {"id": "g1", "kind": "rate", "start": 0.0, "end": 1.0,
                 "source_at_start": 0.0, "rate": 1.0},
                {"id": "g2-freeze", "kind": "freeze", "start": 1.0, "end": 2.0,
                 "source": round(m5, 9)},
                {"id": "g3-rev", "kind": "rate", "start": 2.0, "end": 3.0,
                 "source_at_start": round(m10, 9), "rate": -1.0},
                {"id": "g4-fwd", "kind": "rate", "start": 3.4, "end": 5.0,
                 "source_at_start": round(m20, 9), "rate": 1.0},
            ],
        }

    def _run_cli(self, *args):
        env = os.environ.copy()
        env["PYTHONPATH"] = str(ROOT) + os.pathsep + env.get("PYTHONPATH", "")
        return subprocess.run(
            [sys.executable, "-m", "contact_sheet", *args],
            cwd=str(ROOT), env=env, capture_output=True, text=True, timeout=600)

    def test_01_generate_vfr_mapping_and_sheets(self):
        proc = self._run_cli("generate", "--plan", str(self.plan_path),
                             "--source", str(self.fix / "numbered_vfr.mkv"),
                             "--outdir", str(self.out_vfr))
        self.assertEqual(proc.returncode, 0, proc.stderr[-2000:] + proc.stdout[-2000:])
        mapping = json.loads((self.out_vfr / "mapping.json").read_text(encoding="utf-8"))
        self.assertEqual(mapping["counts"]["slots"], 12)
        self.assertEqual(mapping["counts"]["ok"], 9)
        self.assertEqual(mapping["counts"]["missing"], 3)
        expected_frames = [2, 10, 5, 5, 5, 6, 5, None, None, 20, 21, None]
        got = [s["frame_index"] if s["status"] == "ok" else None for s in mapping["slots"]]
        self.assertEqual(got, expected_frames, f"映射帧号不符: {got}")
        reasons = {s["slot"]: s["missing_reason"] for s in mapping["slots"] if s["status"] != "ok"}
        self.assertEqual(reasons[8], "before_source_start")
        self.assertEqual(reasons[9], "no_curve_coverage")
        self.assertEqual(reasons[12], "after_source_end")
        # F5 四格复用 (停格 3 格 + 倒放回访 1 格)
        groups = mapping["duplicate_groups"]
        self.assertEqual(len(groups), 1)
        self.assertEqual(groups[0]["frame_index"], 5)
        self.assertEqual(groups[0]["slots"], [3, 4, 5, 7])
        # 产物文件
        self.assertTrue((self.out_vfr / "contact_sheet_01.png").is_file())
        self.assertTrue((self.out_vfr / "contact_sheet_02.png").is_file())
        self.assertTrue((self.out_vfr / "duplicates_sheet.png").is_file())
        self.assertTrue((self.out_vfr / "report.md").is_file())
        self.assertTrue((self.out_vfr / "mapping.csv").is_file())
        sheet = read_png(self.out_vfr / "contact_sheet_01.png")
        self.assertGreater(sheet.width, 400)
        # 单帧: 9 张有效格子文件; 缺失格没有文件
        slot_files = sorted((self.out_vfr / "frames").glob("slot_*.png"))
        self.assertEqual(len(slot_files), 9)
        for missing_slot in (8, 9, 12):
            self.assertFalse((self.out_vfr / "frames" / f"slot_{missing_slot:04d}.png").exists())
        self.assertFalse((self.out_vfr / "_seq").exists(), "暂存 _seq 应被清理")

    def test_02_exact_pixel_verification_against_masters(self):
        proc = self._run_cli("verify", "--outdir", str(self.out_vfr),
                             "--masters", str(self.fix / "masters"),
                             "--check", "exact")
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        report = json.loads((self.out_vfr / "verification" / "verify_report.json")
                            .read_text(encoding="utf-8"))
        self.assertTrue(report["all_passed"], json.dumps(report["results"], ensure_ascii=False)[:2000])
        self.assertEqual(report["checks_failed"], 0)
        self.assertEqual(report["checks_passed"], 9)

    def test_03_check_video_built(self):
        proc = self._run_cli("check-video", "--outdir", str(self.out_vfr), "--fps", "2")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        video = self.out_vfr / "verification" / "mapping_check.mp4"
        self.assertTrue(video.is_file() and video.stat().st_size > 1000)
        probe = subprocess.run(
            ["ffprobe", "-v", "error", "-count_frames", "-select_streams", "v:0",
             "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0", str(video)],
            capture_output=True, text=True)
        self.assertEqual(probe.returncode, 0, probe.stderr)
        self.assertIn("12", probe.stdout)  # 12 个格子 -> 12 帧

    def test_04_cfr_h264_glyph_and_barcode_verification(self):
        proc = self._run_cli("generate", "--plan", str(self.plan_path),
                             "--source", str(self.fix / "numbered_cfr.mp4"),
                             "--outdir", str(self.out_cfr))
        self.assertEqual(proc.returncode, 0, proc.stderr[-2000:])
        proc = self._run_cli("verify", "--outdir", str(self.out_cfr),
                             "--layout", str(self.fix / "layout.json"),
                             "--check", "glyph")
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        report = json.loads((self.out_cfr / "verification" / "verify_report.json")
                            .read_text(encoding="utf-8"))
        self.assertTrue(report["all_passed"],
                        json.dumps(report["results"], ensure_ascii=False)[:3000])
        # 每个有效格都应有 glyph 与 barcode 两项 PASS
        for item in report["results"]:
            if item.get("status") == "missing":
                continue
            self.assertTrue(item["checks"]["glyph"]["ok"], item)
            self.assertTrue(item["checks"]["barcode"]["ok"], item)


if __name__ == "__main__":
    unittest.main(verbosity=2)
