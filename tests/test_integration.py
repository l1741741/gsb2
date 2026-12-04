"""端到端集成测试: 生成小案例 -> CLI check/merge -> ffprobe/原始流核对。

需要本机 ffmpeg/ffprobe (任务本身的前置条件); 缺失时跳过。
"""

import contextlib
import io
import json
import os
import shutil
import subprocess
import tempfile
import unittest
from fractions import Fraction
from pathlib import Path

from replaymerge.cli import main as cli_main
from replaymerge.demo_case import generate_case
from replaymerge.probe import count_video_frames, probe_media

FFMPEG = shutil.which("ffmpeg")
FFPROBE = shutil.which("ffprobe")

PROTOTYPES = {
    "R": (192, 57, 43),    # 来源 A 红
    "B": (36, 113, 163),   # 来源 B 蓝
    "G": (39, 174, 96),    # 来源 C 绿
    "K": (0, 0, 0),        # 黑画面缺口
}


def run_cli(argv):
    out, err = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        rc = cli_main(argv)
    return rc, out.getvalue(), err.getvalue()


def decode_raw_rgb(mp4: Path, width: int, height: int) -> bytes:
    p = subprocess.run(
        ["ffmpeg", "-hide_banner", "-loglevel", "error", "-i", str(mp4),
         "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
        capture_output=True, check=True)
    return p.stdout


def color_runs(rgb: bytes, width: int, height: int) -> list[tuple[str, int]]:
    frame_size = width * height * 3
    n_frames = len(rgb) // frame_size

    def classify(r, g, b):
        best, best_d = "?", 1 << 60
        for name, (pr, pg, pb) in PROTOTYPES.items():
            d = (r - pr) ** 2 + (g - pg) ** 2 + (b - pb) ** 2
            if d < best_d:
                best, best_d = name, d
        return best

    runs: list[tuple[str, int]] = []
    prev, count = None, 0
    for f in range(n_frames):
        off = f * frame_size
        r = g = b = 0
        n = width * height
        for i in range(off, off + frame_size, 3):
            r += rgb[i]
            g += rgb[i + 1]
            b += rgb[i + 2]
        label = classify(r // n, g // n, b // n)
        if label == prev:
            count += 1
        else:
            if prev is not None:
                runs.append((prev, count))
            prev, count = label, 1
    runs.append((prev, count))
    return runs


def decode_audio_samples(mp4: Path) -> int:
    p = subprocess.run(
        ["ffmpeg", "-hide_banner", "-loglevel", "error", "-i", str(mp4),
         "-f", "s16le", "-ac", "2", "-ar", "48000", "-"],
        capture_output=True, check=True)
    return len(p.stdout) // 4  # 2 bytes/sample * 2 channels


@unittest.skipUnless(FFMPEG and FFPROBE, "需要本机 ffmpeg/ffprobe")
class IntegrationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = Path(tempfile.mkdtemp(prefix="rm-it-"))
        cls.case = cls.tmp / "case"
        info = generate_case(cls.case, width=200, height=140, fps=30, sample_rate=48000)
        cls.manifest = Path(info["manifest"])
        cls.width, cls.height = 200, 140

    def test_01_check_writes_report(self):
        report = self.tmp / "check.plan.json"
        rc, out, err = run_cli([
            "check", str(self.manifest), "--report", str(report)])
        self.assertEqual(rc, 0, msg=err + out[-2000:])
        self.assertTrue(report.exists())
        data = json.loads(report.read_text(encoding="utf-8"))
        self.assertEqual(data["total"]["video_frames"], 360)
        self.assertEqual(data["total"]["audio_samples"], 576000)
        self.assertEqual(len(data["timeline"]), 4)
        ids = [s["id"] for s in data["segments"]]
        self.assertEqual(ids, ["A", "B", "C"])
        # 报告包含源文件、实际选用范围、目标区间、补齐策略
        b = next(s for s in data["segments"] if s["id"] == "B")
        self.assertEqual(b["actual_source_range_seconds"], ["1.000000", "4.000000"])
        gap = data["timeline"][2]
        self.assertEqual(gap["gap_strategy"], "black")
        self.assertEqual(gap["video_frames"], 45)

    def test_02_merge_black_exact_frames_and_colors(self):
        out_mp4 = self.tmp / "black.mp4"
        report = self.tmp / "black.plan.json"
        rc, out, err = run_cli([
            "merge", str(self.manifest), "-o", str(out_mp4),
            "--gap-mode", "black", "--report", str(report)])
        self.assertEqual(rc, 0, msg=err + out[-3000:])
        self.assertTrue(out_mp4.exists() and out_mp4.stat().st_size > 0)

        self.assertEqual(count_video_frames(out_mp4, FFPROBE), 360)
        media = probe_media(out_mp4, FFPROBE)
        self.assertEqual(media.video.codec_name, "h264")
        self.assertEqual(media.video.r_frame_rate, Fraction(30, 1))
        self.assertEqual(media.audio.sample_rate, 48000)
        self.assertEqual(media.audio.channels, 2)

        rgb = decode_raw_rgb(out_mp4, self.width, self.height)
        runs = color_runs(rgb, self.width, self.height)
        # A 红 120; B 蓝 90; 黑缺口 45; C 绿 105
        self.assertEqual(runs, [("R", 120), ("B", 90), ("K", 45), ("G", 105)],
                         msg=f"color runs: {runs}")

        # AAC 成片解码样点数应与计划一致 (本机构建带 edit list 补偿)
        samples = decode_audio_samples(out_mp4)
        self.assertAlmostEqual(samples, 576000, delta=4096)

    def test_03_merge_hold_freezes_previous_frame(self):
        out_mp4 = self.tmp / "hold.mp4"
        rc, out, err = run_cli([
            "merge", str(self.manifest), "-o", str(out_mp4),
            "--gap-mode", "hold"])
        self.assertEqual(rc, 0, msg=err + out[-3000:])
        self.assertEqual(count_video_frames(out_mp4, FFPROBE), 360)
        rgb = decode_raw_rgb(out_mp4, self.width, self.height)
        runs = color_runs(rgb, self.width, self.height)
        # 缺口 45 帧冻结 B 的末帧 -> 归入 B 色段: R120, B(90+45)=135, G105, 无黑段
        self.assertEqual(runs, [("R", 120), ("B", 135), ("G", 105)],
                         msg=f"color runs: {runs}")

    def test_04_pcm_output_sample_exact(self):
        out_mp4 = self.tmp / "pcm.mp4"
        rc, out, err = run_cli([
            "merge", str(self.manifest), "-o", str(out_mp4),
            "--audio-codec", "pcm"])
        self.assertEqual(rc, 0, msg=err + out[-3000:])
        media = probe_media(out_mp4, FFPROBE)
        self.assertEqual(media.audio.codec_name, "pcm_s16le")
        samples = decode_audio_samples(out_mp4)
        self.assertEqual(samples, 576000)  # PCM 逐点精确, 无编码器填充

    def test_05_preflight_failures_before_output(self):
        # 材料不存在
        bad_missing = self.tmp / "missing.json"
        bad_missing.write_text(json.dumps({"segments": [
            {"id": "X", "file": "no-such-file.mp4", "origin": "0",
             "range": {"in": "0", "out": "1"}}]}), encoding="utf-8")
        out1 = self.tmp / "should-not-exist-1.mp4"
        rc, out, err = run_cli(["merge", str(bad_missing), "-o", str(out1)])
        self.assertEqual(rc, 2)
        self.assertFalse(out1.exists())
        self.assertIn("打不开", err + out)

        # 区间越界 (复用已生成的 A 源, 它只有 5s)
        bad_range = self.tmp / "range.json"
        bad_range.write_text(json.dumps({"segments": [
            {"id": "A", "file": str(self.case / "sources" / "source_a.mp4"),
             "origin": "0", "range": {"in": "0", "out": "99"}}]}), encoding="utf-8")
        out2 = self.tmp / "should-not-exist-2.mp4"
        rc, out, err = run_cli(["merge", str(bad_range), "-o", str(out2)])
        self.assertEqual(rc, 2)
        self.assertFalse(out2.exists())
        self.assertIn("越界", err + out)

    def test_06_demo_cli_generates_case(self):
        demo_dir = self.tmp / "cli-demo"
        rc, out, err = run_cli(["demo", str(demo_dir), "--width", "160", "--height", "120"])
        self.assertEqual(rc, 0, msg=err + out[-2000:])
        self.assertTrue((demo_dir / "manifest.json").exists())
        self.assertTrue((demo_dir / "sources" / "source_a.mp4").exists())
        self.assertTrue((demo_dir / "sources" / "source_c.mp4").exists())


if __name__ == "__main__":
    unittest.main(verbosity=2)
