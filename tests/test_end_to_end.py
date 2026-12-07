"""端到端测试：合成夹具、独立复算差值与窗口报告、断言诊断结论。

“独立复算”意味着测试不调用被测代码的统计函数，而是直接从写出的
WAV/CSV 重新读数核对，避免同一套实现自我验证。
"""

import csv
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

# 隔离模式（python -I）下 discover 不注入仓库根，显式补入。
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from audio_check.diagnose import compute_windows, diagnose, merge_regions
from audio_check.manifest import parse_manifest
from audio_check.mix import build_remix
from audio_check import synth
from audio_check.wavio import read_wav

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SR = synth.SR


class TestEndToEnd(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.work = tempfile.mkdtemp(prefix="ac_e2e_")
        cls.fixtures = os.path.join(cls.work, "fixtures")
        synth.generate_fixtures(cls.fixtures)
        cls.manifest = os.path.join(cls.fixtures, "manifest.csv")
        cls.out_dirs: dict[str, str] = {}
        for variant in ("exact", "offset", "invert", "gap"):
            out = os.path.join(cls.work, f"out_{variant}")
            cls._run_cli(variant, out)
            cls.out_dirs[variant] = out

    @classmethod
    def tearDownClass(cls) -> None:
        shutil.rmtree(cls.work, ignore_errors=True)

    @classmethod
    def _run_cli(cls, variant: str, out: str) -> None:
        master = os.path.join(cls.fixtures, variant, "master_24bit.wav")
        proc = subprocess.run(
            [sys.executable, "-I",
             os.path.join(ROOT, "verify_audio.py"),
             "check", master, cls.manifest, "-o", out],
            cwd=ROOT, capture_output=True, text=True, check=False,
        )
        cls._last = proc
        expected = 0 if variant == "exact" else 3
        assert proc.returncode == expected, (
            f"{variant}: 退出码 {proc.returncode}，期望 {expected}\n"
            f"{proc.stdout}\n{proc.stderr}"
        )

    @classmethod
    def _analysis(cls, variant: str):
        """每个变体只构建一次混音/窗口/诊断，测试间共享。"""
        if not hasattr(cls, "_cache"):
            cls._cache = {}
        if variant not in cls._cache:
            result = build_remix(
                os.path.join(cls.fixtures, variant,
                             "master_24bit.wav"),
                parse_manifest(cls.manifest),
            )
            windows = compute_windows(
                result, 0.1, silence_db=-60.0,
                abs_peak=2e-4, rel_db=-40.0,
            )
            regions = merge_regions(windows)
            findings = diagnose(
                result, windows, regions,
                max_lag_samples=round(0.05 * SR), silence_db=-60.0,
            )
            cls._cache[variant] = (result, windows, regions, findings)
        return cls._cache[variant]

    # ------------------------------------------------------------------ #
    # 要求 2/5：差值 WAV 可独立复算，且不做整数限幅
    # ------------------------------------------------------------------ #
    def test_diff_wav_matches_independent_recomputation(self) -> None:
        for variant in self.out_dirs:
            with self.subTest(variant=variant):
                master = read_wav(os.path.join(
                    self.fixtures, variant, "master_24bit.wav"))
                diff_wav = read_wav(os.path.join(
                    self.out_dirs[variant], "diff_float.wav"))
                mix_wav = read_wav(os.path.join(
                    self.out_dirs[variant], "remix_float.wav"))
                result = self._analysis(variant)[0]
                n = result.n_frames
                self.assertEqual(diff_wav.n_frames, n)
                self.assertEqual(mix_wav.n_frames, n)
                for ch in range(2):
                    for i in range(n):
                        # 独立公式：diff = mix - master
                        self.assertAlmostEqual(
                            diff_wav.channels[ch][i],
                            mix_wav.channels[ch][i]
                            - master.channels[ch][i],
                            places=5,
                        )
                        self.assertAlmostEqual(
                            diff_wav.channels[ch][i],
                            result.diff[ch][i], places=5,
                        )

    def test_exact_residual_at_quantization_floor(self) -> None:
        # 分轨为 16bit PCM（量化步长约 2^-15），准确抵消后残差峰值应停在
        # 该量化地板附近，而不是浮点零，也不应达到可疑门限（2e-4）。
        diff = read_wav(os.path.join(
            self.out_dirs["exact"], "diff_float.wav"))
        peak = max(abs(v) for ch in diff.channels for v in ch)
        self.assertLess(peak, 2.0 ** -14)
        self.assertGreater(peak, 0.0)  # 确实保留了量化残差，未被清零
        with open(os.path.join(self.out_dirs["exact"],
                               "report.txt"), encoding="utf-8") as fh:
            report = fh.read()
        self.assertIn("可疑窗口 0/80", report)
        self.assertIn("无差异区段", report)

    # ------------------------------------------------------------------ #
    # 要求 3/5：窗口报告可从 CSV 复算
    # ------------------------------------------------------------------ #
    def test_window_csv_recomputable(self) -> None:
        for variant, out in self.out_dirs.items():
            with self.subTest(variant=variant):
                result, windows = self._analysis(variant)[:2]
                with open(os.path.join(out, "windows.csv"),
                          encoding="utf-8") as fh:
                    rows = list(csv.DictReader(fh))
                self.assertEqual(len(rows), 2 * len(windows))
                for row in rows:
                    w = windows[int(row["window"])]
                    ch = 0 if row["channel"] == "左" else 1
                    self.assertAlmostEqual(
                        float(row["diff_rms"]), w.diff_rms[ch], places=9)
                    self.assertEqual(int(row["suspicious"]),
                                     int(w.suspicious[ch]))
                    self.assertEqual(int(row["master_active"]),
                                     int(w.active[ch]))
                    if not w.active[ch]:
                        # 母带静音：相对比例必须留空，不能给出 0 分母比例。
                        self.assertEqual(row["rel_db"], "")
                    else:
                        self.assertAlmostEqual(
                            float(row["rel_db"]), w.rel_db[ch], places=2)

    # ------------------------------------------------------------------ #
    # 要求 4/5：三类故障诊断与证据
    # ------------------------------------------------------------------ #
    def _findings(self, variant: str):
        return self._analysis(variant)

    def test_offset_diagnosed_as_fixed_lag_240(self) -> None:
        _, _, regions, findings = self._findings("offset")
        offsets = [f for f in findings if f.kind == "offset"]
        self.assertTrue(regions)
        self.assertEqual(len(offsets), 2)  # 左右各一条
        for f in offsets:
            self.assertEqual(f.evidence["lag"], synth.OFFSET_SAMPLES)
            self.assertTrue(f.evidence["fixed"])
            self.assertIn("music", f.candidates)
            self.assertLess(f.evidence["pearson"], -0.9)
        self.assertNotIn("unexplained", {f.kind for f in findings})

    def test_invert_diagnosed_with_positive_correlation(self) -> None:
        _, _, _, findings = self._findings("invert")
        inverts = [f for f in findings if f.kind == "invert"]
        self.assertEqual(len(inverts), 2)
        for f in inverts:
            self.assertGreater(f.evidence["pearson"], 0.99)
            self.assertIn("music", f.candidates)
        # 反相案例不应同时误报错位。
        self.assertFalse(any(f.kind == "offset" for f in findings))

    def test_gap_diagnosed_with_time_span_and_stem(self) -> None:
        _, _, _, findings = self._findings("gap")
        gaps = [f for f in findings if f.kind == "gap"]
        self.assertTrue(gaps)
        for f in gaps:
            self.assertIn("music", f.candidates)
            self.assertGreaterEqual(f.start, synth.GAP_START - SR)
            self.assertLessEqual(f.end, synth.GAP_START + synth.GAP_LEN + SR)
            self.assertGreater(f.evidence["pearson"], 0.99)
        # 缺段与反相形态相似，命中缺段证据后不得再误报反相。
        self.assertFalse(any(f.kind == "invert" for f in findings))

    def test_exact_has_no_findings(self) -> None:
        _, _, regions, findings = self._findings("exact")
        self.assertEqual(regions, [])
        self.assertEqual(findings, [])

    # ------------------------------------------------------------------ #
    # 要求 1：越界丢弃统计（负偏移头部 + 超长尾部）
    # ------------------------------------------------------------------ #
    def test_dropped_head_and_tail_reported(self) -> None:
        result = self._analysis("exact")[0]
        by_stem = {}
        for d in result.dropped:
            by_stem.setdefault(d.stem, []).append(d)
        voice = {d.where: d for d in by_stem["voice"]}
        self.assertEqual(voice["head"].samples, round(0.1 * SR))
        # voice 文件比母带长 VOICE_TAIL，且起点提前 0.1s，
        # 尾部落出 = VOICE_TAIL - 0.1s = 14400 - 4800。
        self.assertEqual(
            voice["tail"].samples,
            synth.VOICE_TAIL - round(0.1 * SR),
        )
        self.assertGreater(voice["head"].source_peak, 0.0)
        fx = {d.where: d for d in by_stem["fx"]}
        self.assertEqual(fx["tail"].samples, round(0.5 * SR))


if __name__ == "__main__":
    unittest.main()
