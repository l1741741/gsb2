"""audiotool 单元/端到端测试：python -m unittest discover -s tests -v"""
import json
import math
import os
import subprocess
import sys
import tempfile
import unittest
from array import array

from audiotool import dsp, fixture as fixture_mod
from audiotool.wavio import WavData, read_wav, write_wav

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
EPS = 1e-12


def _tone(n, freq, rate, amp, phase=math.pi / 4.0):
    return array("d", [amp * math.sin(2 * math.pi * freq * i / rate + phase) for i in range(n)])


def _stereo(left, right, rate=48000):
    return WavData(channels=[array("d", left), array("d", right)],
                   sample_rate=rate, sample_width=2, is_float=False)


class FixtureTests(unittest.TestCase):
    def setUp(self):
        self.wav, self.meta = fixture_mod.build_fixture()

    def test_first_and_last_samples_match_metadata(self):
        for sec in self.meta["sections"]:
            s, e = sec["start"], sec["end"]
            self.assertAlmostEqual(self.wav.channels[0][s],
                                   sec["first_sample"]["left"], places=15)
            self.assertAlmostEqual(self.wav.channels[1][s],
                                   sec["first_sample"]["right"], places=15)
            self.assertAlmostEqual(self.wav.channels[0][e - 1],
                                   sec["last_sample"]["left"], places=15)
            self.assertAlmostEqual(self.wav.channels[1][e - 1],
                                   sec["last_sample"]["right"], places=15)
            # 首样本等于理论正弦值（非零，带 pi/4 相位）
            self.assertAlmostEqual(self.wav.channels[0][s],
                                   sec["expected_first_value"], places=15)

    def test_section_layout_is_non_window_aligned(self):
        lengths = [sec["frames"] for sec in self.meta["sections"]]
        self.assertTrue(any(n % 2048 != 0 for n in lengths))
        self.assertEqual(lengths, [5000, 3000, 19999, 2500])
        self.assertEqual(self.wav.num_frames, sum(lengths))

    def test_fold_energy_per_section_matches_metadata(self):
        mono = dsp.fold_mono(self.wav)
        for sec in self.meta["sections"]:
            s, e = sec["start"], sec["end"]
            n = e - s
            power = sum(v * v for v in mono.channels[0][s:e]) / n
            if sec["fold_power"] == 0.0:
                self.assertEqual(power, 0.0)
                self.assertIsNone(sec["fold_dbfs"])
            else:
                self.assertAlmostEqual(power, sec["fold_power"], places=12)
                self.assertAlmostEqual(10 * math.log10(power), sec["fold_dbfs"], places=10)

    def test_silence_section_is_truly_zero(self):
        silence = self.meta["sections"][3]
        s, e = silence["start"], silence["end"]
        self.assertTrue(all(v == 0.0 for v in self.wav.channels[0][s:e]))
        self.assertTrue(all(v == 0.0 for v in self.wav.channels[1][s:e]))

    def test_inverse_section_is_fully_opposed(self):
        inv = self.meta["sections"][2]
        s, e = inv["start"], inv["end"]
        for i in range(s, e):
            self.assertAlmostEqual(self.wav.channels[0][i], -self.wav.channels[1][i], places=15)


class AnalysisTests(unittest.TestCase):
    def setUp(self):
        self.wav, self.meta = fixture_mod.build_fixture()
        self.stats = dsp.analyze_windows(self.wav, window=2048, hop=1024,
                                         silence_dbfs=-60.0)

    def test_silence_never_reported_as_inverse(self):
        for st in self.stats:
            if st.silent:
                self.assertFalse(st.near_inverse)
                self.assertEqual(st.corr, 0.0)
        # 静音段内部至少有一个完整静音窗
        sil = self.meta["sections"][3]
        fully_silent = [st for st in self.stats
                        if st.start >= sil["start"] and st.end <= sil["end"]]
        self.assertTrue(fully_silent)
        self.assertTrue(all(st.silent for st in fully_silent))

    def test_center_section_is_correlated_and_lossless(self):
        center = self.meta["sections"][0]
        wins = [st for st in self.stats if st.start >= center["start"]
                and st.end <= center["end"]]
        self.assertTrue(wins)
        for st in wins:
            self.assertGreater(st.corr, 0.999)
            self.assertLess(st.fold_loss_db, 0.01)
            self.assertFalse(st.near_inverse)

    def test_inverse_section_flagged_and_collapsed(self):
        inv = self.meta["sections"][2]
        wins = [st for st in self.stats if st.start >= inv["start"]
                and st.end <= inv["end"]]
        self.assertTrue(wins)
        for st in wins:
            self.assertTrue(st.near_inverse)
            self.assertTrue(st.fold_collapsed)
            self.assertLess(st.corr, -0.999)
            self.assertEqual(st.fold_db, -math.inf)

    def test_left_only_section_flagged_one_sided(self):
        left = self.meta["sections"][1]
        wins = [st for st in self.stats if st.start >= left["start"]
                and st.end <= left["end"]]
        self.assertTrue(wins)
        self.assertTrue(any(st.one_sided for st in wins))

    def test_ranges_merge_and_locate_within_inverse_section(self):
        collapsed = dsp.merge_flagged_ranges(self.stats, "fold_collapsed")
        inverse = dsp.merge_flagged_ranges(self.stats, "near_inverse")
        self.assertTrue(collapsed and inverse)
        inv = self.meta["sections"][2]
        # 合并范围必须落在反相段附近并覆盖其核心（边界跨段窗允许向外扩）
        core = collapsed[0]
        self.assertLessEqual(core["start"], inv["start"] + 2048)
        self.assertGreaterEqual(core["end"], inv["end"] - 2048)
        self.assertTrue(all(inv["start"] - 2048 <= w_start for w_start in [core["start"]]))

    def test_aligned_synthetic_ranges_have_exact_boundaries(self):
        # 自定义 8192 样本：前半静音，后半全反相 —— 边界与 2048 窗对齐
        n = 8192
        rate = 48000
        left = array("d", [0.0]) * n
        right = array("d", [0.0]) * n
        for i in range(n // 2, n):
            v = 0.3 * math.sin(2 * math.pi * 440 * i / rate)
            left[i], right[i] = v, -v
        wav = _stereo(left, right, rate)
        stats = dsp.analyze_windows(wav, 2048, 2048, silence_dbfs=-60.0)
        sil = dsp.merge_flagged_ranges(stats, "silent")
        col = dsp.merge_flagged_ranges(stats, "fold_collapsed")
        self.assertEqual([(r["start"], r["end"]) for r in sil], [(0, n // 2)])
        self.assertEqual([(r["start"], r["end"]) for r in col], [(n // 2, n)])

    def test_last_partial_window_is_included(self):
        stats = dsp.analyze_windows(self.wav, 2048, 1024)
        self.assertEqual(stats[-1].end, self.wav.num_frames)
        self.assertLessEqual(stats[-1].end - stats[-1].start, 2048)


class WidthTests(unittest.TestCase):
    def setUp(self):
        self.wav, self.meta = fixture_mod.build_fixture()

    def test_center_signal_keeps_amplitude_at_any_width(self):
        for w in (0.0, 0.5, 2.0):
            seg = dsp.WidthSegment(0, self.wav.num_frames, w)
            out = dsp.apply_width(self.wav, [seg])
            center = self.meta["sections"][0]
            for i in range(center["start"], center["end"], 97):
                self.assertAlmostEqual(out.channels[0][i], self.wav.channels[0][i], places=12)
                self.assertAlmostEqual(out.channels[1][i], self.wav.channels[1][i], places=12)

    def test_zero_width_collapses_to_dual_mono(self):
        seg = dsp.WidthSegment(0, self.wav.num_frames, 0.0)
        out = dsp.apply_width(self.wav, [seg])
        for i in range(0, self.wav.num_frames, 53):
            m = 0.5 * (self.wav.channels[0][i] + self.wav.channels[1][i])
            self.assertAlmostEqual(out.channels[0][i], m, places=12)
            self.assertAlmostEqual(out.channels[1][i], m, places=12)

    def test_left_only_source_moves_continuously_across_fades(self):
        # 段从 left_only 中部开始：宽度 0 + 长淡入淡出，逐样本差分必须有界（无跳变）
        left_sec = self.meta["sections"][1]
        s, e = left_sec["start"] + 500, left_sec["end"] - 500
        seg = dsp.WidthSegment(s, e, 0.0, fade_in=400, fade_out=400)
        out = dsp.apply_width(self.wav, [seg])
        for ch in out.channels:
            diffs = [abs(ch[i] - ch[i - 1]) for i in range(s + 1, e)]
        # 源信号相邻差分上限
        src_diffs = [abs(self.wav.channels[0][i] - self.wav.channels[0][i - 1])
                     for i in range(s + 1, e)]
        self.assertLess(max(diffs), max(src_diffs) * 1.5 + EPS)
        # 段外保持原样
        self.assertAlmostEqual(out.channels[0][s - 1], self.wav.channels[0][s - 1], places=15)
        self.assertAlmostEqual(out.channels[1][e], self.wav.channels[1][e], places=15)

    def test_width_does_not_change_fold_signal(self):
        n = self.wav.num_frames
        out = dsp.apply_width(self.wav, [dsp.WidthSegment(0, n, 0.0)])
        out2 = dsp.apply_width(self.wav, [
            dsp.WidthSegment(0, 4000, 2.5, fade_in=300, fade_out=300),
            dsp.WidthSegment(5000, n, 0.3, fade_in=200, fade_out=200),
        ])
        m1 = dsp.fold_mono(out).channels[0]
        m2 = dsp.fold_mono(out2).channels[0]
        m0 = dsp.fold_mono(self.wav).channels[0]
        for i in range(0, n, 31):
            self.assertAlmostEqual(m1[i], m0[i], places=12)
            self.assertAlmostEqual(m2[i], m0[i], places=12)

    def test_overlapping_segments_rejected(self):
        with self.assertRaises(ValueError):
            dsp.build_width_curve(10000, [
                dsp.WidthSegment(0, 5000, 0.5),
                dsp.WidthSegment(4000, 9000, 0.2),
            ])

    def test_fade_longer_than_segment_rejected(self):
        with self.assertRaises(ValueError):
            dsp.WidthSegment(0, 100, 0.0, fade_in=60, fade_out=60).validate(1000)

    def test_curve_is_one_outside_segments_and_ramp_is_monotonic(self):
        seg = dsp.WidthSegment(2000, 6000, 0.0, fade_in=1000, fade_out=1000)
        curve = dsp.build_width_curve(10000, [seg])
        self.assertEqual(curve[0], 1.0)
        self.assertEqual(curve[9999], 1.0)
        self.assertEqual(curve[3500], 0.0)
        ramp_in = [curve[i] for i in range(2000, 3000)]
        self.assertTrue(all(ramp_in[i] >= ramp_in[i + 1] for i in range(len(ramp_in) - 1)))

    def test_rate_and_length_preserved(self):
        out = dsp.apply_width(self.wav, [dsp.WidthSegment(0, self.wav.num_frames, 0.3)])
        self.assertEqual(out.num_frames, self.wav.num_frames)
        self.assertEqual(out.sample_rate, self.wav.sample_rate)


class GainAndClippingTests(unittest.TestCase):
    def test_equal_gain_on_both_channels(self):
        wav, _ = fixture_mod.build_fixture()
        g = dsp.gain_db_to_linear(-6.0)
        out = dsp.apply_gain(wav, g)
        for i in range(0, wav.num_frames, 101):
            for c in (0, 1):
                self.assertAlmostEqual(out.channels[c][i], wav.channels[c][i] * g, places=14)

    def test_headroom_detection(self):
        wav = _stereo([0.5, -0.5], [0.25, -0.25])
        self.assertAlmostEqual(dsp.clipping_headroom_db(wav), -20 * math.log10(0.5), places=10)

    def test_integer_write_reports_clipped_samples(self):
        wav = _stereo([1.2, -1.2], [0.0, 0.0])
        with tempfile.TemporaryDirectory() as d:
            info = write_wav(os.path.join(d, "x.wav"), wav, sample_width=2, is_float=False)
            self.assertGreater(info["clipped_samples"], 0)
            back = read_wav(os.path.join(d, "x.wav"))
            self.assertAlmostEqual(back.channels[0][0], 32767 / 32768.0, places=5)

    def test_float_write_never_clips(self):
        wav = _stereo([1.2, -1.2], [0.0, 0.0])
        with tempfile.TemporaryDirectory() as d:
            info = write_wav(os.path.join(d, "x.wav"), wav, sample_width=4, is_float=True)
            self.assertEqual(info["clipped_samples"], 0)
            back = read_wav(os.path.join(d, "x.wav"))
            self.assertAlmostEqual(back.channels[0][0], 1.2, places=6)


class WavRoundTripTests(unittest.TestCase):
    def test_16bit_roundtrip_and_24bit(self):
        wav, _ = fixture_mod.build_fixture()
        for width, is_float in ((2, False), (3, False), (4, True)):
            with tempfile.TemporaryDirectory() as d:
                p = os.path.join(d, "t.wav")
                write_wav(p, wav, sample_width=width, is_float=is_float)
                back = read_wav(p)
                self.assertEqual(back.sample_rate, wav.sample_rate)
                self.assertEqual(back.num_frames, wav.num_frames)
                tol = 1e-4 if width == 2 else 1e-7
                for i in range(0, wav.num_frames, 257):
                    self.assertAlmostEqual(back.channels[0][i], wav.channels[0][i], delta=tol)
                    self.assertAlmostEqual(back.channels[1][i], wav.channels[1][i], delta=tol)

    def test_mono_file_rejected(self):
        wav = WavData(channels=[array("d", [0.1, 0.2])], sample_rate=8000,
                      sample_width=2, is_float=False)
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "mono.wav")
            write_wav(p, wav)
            with self.assertRaises(ValueError):
                read_wav(p).require_stereo()


class CliEndToEndTests(unittest.TestCase):
    def run_cli(self, *args):
        return subprocess.run(
            [sys.executable, "-m", "audiotool", *args],
            cwd=ROOT, capture_output=True, text=True)

    def test_full_workflow(self):
        with tempfile.TemporaryDirectory() as d:
            fx = os.path.join(d, "fx")
            r = self.run_cli("fixture", "--out", fx)
            self.assertEqual(r.returncode, 0, r.stderr)
            wav_path = os.path.join(fx, "fixture_stereo.wav")
            with open(os.path.join(fx, "fixture_stereo.meta.json")) as fh:
                meta = json.load(fh)

            # analyze：存在不可修复范围 -> strict 退出码 2
            audit = os.path.join(d, "audit")
            r = self.run_cli("analyze", wav_path, "--out", audit, "--strict")
            self.assertEqual(r.returncode, 2, r.stderr)
            self.assertTrue(os.path.exists(os.path.join(audit, "report.html")))
            with open(os.path.join(audit, "report.json")) as fh:
                report = json.load(fh)
            self.assertTrue(report["ranges"]["fold_collapsed_unfixable_by_width"])
            self.assertTrue(all(not w["near_inverse"] for w in report["windows"] if w["silent"]))

            # render：把反相段收窄到 0（仍救不回折叠 —— 报告必须标清）
            edits = {
                "segments": [{
                    "start": meta["sections"][2]["start"],
                    "end": meta["sections"][2]["end"],
                    "width": 0.0,
                    "fade_in": "10ms", "fade_out": "10ms",
                }]
            }
            edits_path = os.path.join(d, "edits.json")
            with open(edits_path, "w") as fh:
                json.dump(edits, fh)
            out = os.path.join(d, "render")

            # dry-run 先看削波
            r = self.run_cli("render", wav_path, "--edits", edits_path,
                             "--out", out, "--dry-run")
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertIn("dry-run", r.stdout)
            self.assertFalse(os.path.exists(os.path.join(out, "after_stereo.wav")))

            r = self.run_cli("render", wav_path, "--edits", edits_path,
                             "--out", out, "--strict", "--listen16",
                             "--output-depth", "float32")
            self.assertEqual(r.returncode, 2, r.stderr)  # 不可修复范围仍在
            for name in ("before_stereo.wav", "after_stereo.wav", "folded_mono.wav",
                         "after_stereo.listen16.wav", "report.html", "report.txt",
                         "report.json"):
                self.assertTrue(os.path.exists(os.path.join(out, name)), name)

            before = read_wav(os.path.join(out, "before_stereo.wav"))
            after = read_wav(os.path.join(out, "after_stereo.wav"))
            mono = read_wav(os.path.join(out, "folded_mono.wav"))
            self.assertEqual(after.sample_rate, before.sample_rate)
            self.assertEqual(after.num_frames, before.num_frames)
            self.assertEqual(mono.num_channels, 1)
            self.assertEqual(mono.num_frames, before.num_frames)

            # 反相段宽度 0 -> 该段处理后双路都是 0（m=0），段外仍有声音
            inv = meta["sections"][2]
            mid = (inv["start"] + inv["end"]) // 2
            self.assertEqual(after.channels[0][mid], 0.0)
            self.assertEqual(after.channels[1][mid], 0.0)
            self.assertNotEqual(before.channels[0][100], 0.0)

            # 试听短段：文件名与 manifest 保留原片采样号
            ex_dir = os.path.join(out, "excerpts")
            with open(os.path.join(ex_dir, "manifest_collapsed.json")) as fh:
                manifest = json.load(fh)
            self.assertTrue(manifest)
            entry = manifest[0]
            self.assertEqual(entry["source_start_sample"],
                             entry["range_detail"]["start"])
            self.assertTrue(
                os.path.exists(os.path.join(ex_dir, entry["files"]["before"])))
            ex = read_wav(os.path.join(ex_dir, entry["files"]["after"]))
            self.assertEqual(ex.num_frames,
                             entry["source_end_sample"] - entry["source_start_sample"])
            # 文件名里编码了原片采样号
            self.assertIn(str(entry["source_start_sample"]), entry["files"]["before"])

    def test_clipping_guard_and_gain_compensation(self):
        with tempfile.TemporaryDirectory() as d:
            # 造一个峰值 > 1 的 float 源
            n = 2000
            left = _tone(n, 440, 48000, 1.1)
            right = array("d", [-v for v in left])
            wav = _stereo(left, right)
            src = os.path.join(d, "hot.wav")
            write_wav(src, wav, sample_width=4, is_float=True)
            out = os.path.join(d, "out")

            # 整数 16-bit 直接写 -> 拒绝，退出码 3
            r = self.run_cli("render", src, "--out", out, "--output-depth", "16")
            self.assertEqual(r.returncode, 3, r.stdout)

            # 同值负增益补偿 -> 成功，报告写明实际变化
            r = self.run_cli("render", src, "--out", out, "--output-depth", "16",
                             "--gain-db", "-1.0")
            self.assertEqual(r.returncode, 0, r.stderr)
            with open(os.path.join(out, "report.json")) as fh:
                report = json.load(fh)
            self.assertAlmostEqual(report["processing"]["gain_db"], -1.0)
            self.assertLessEqual(report["processing"]["peak_after"], 1.0 + EPS)
            self.assertEqual(report["processing"]["clipped_samples"], 0)

            # float 输出不削波
            r = self.run_cli("render", src, "--out", os.path.join(d, "out2"),
                             "--output-depth", "float32")
            self.assertEqual(r.returncode, 0, r.stderr)

    def test_all_silent_file_renders_and_reports_without_inf_in_json(self):
        with tempfile.TemporaryDirectory() as d:
            n = 4800
            zeros = array("d", [0.0]) * n
            wav = _stereo(zeros, array("d", zeros))
            src = os.path.join(d, "silent.wav")
            write_wav(src, wav)
            out = os.path.join(d, "out")
            r = self.run_cli("render", src, "--out", out)
            self.assertEqual(r.returncode, 0, r.stderr)
            with open(os.path.join(out, "report.json")) as fh:
                report = json.load(fh)  # 严格 JSON：含 inf 会直接抛异常
            self.assertTrue(all(w["silent"] for w in report["windows"]))
            self.assertTrue(all(not w["near_inverse"] for w in report["windows"]))
            self.assertIsNone(report["processing"]["headroom_db"])
            self.assertTrue(os.path.exists(os.path.join(out, "folded_mono.wav")))


if __name__ == "__main__":
    unittest.main()
