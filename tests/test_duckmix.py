"""duckmix 单元/集成测试（纯标准库 unittest，无需 numpy/pytest）。

运行:
    python3 -m unittest discover -s tests -v
"""

from __future__ import annotations

import array
import math
import os
import struct
import sys
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

from duckmix.cli import main as cli_main  # noqa: E402
from duckmix.detect import _fsm, analyze_dialogue  # noqa: E402
from duckmix.planner import check_continuity, merge_intervals, plan_automation  # noqa: E402
from duckmix.pipeline import run_mix  # noqa: E402
from duckmix.wavio import (  # noqa: E402
    WavData,
    encode_int16,
    read_int16_samples,
    read_wav,
    write_wav,
)

SR = 8000


def tone(n: int, freq: float, amp: float = 0.5, sr: int = SR,
         start: int = 0, fade: int = 160) -> "array.array":
    ch = array.array("d", [0.0]) * n
    for i in range(start, n):
        u = i - start
        env = 1.0
        if u < fade:
            env = u / fade
        if n - i - 1 < fade:
            env = min(env, (n - i - 1) / fade)
        ch[i] = amp * env * math.sin(2.0 * math.pi * freq * i / sr)
    return ch


def write_wav_file(path: str, sr: int, channels) -> None:
    write_wav(path, sr, channels)


def write_pcm24(path: str, sr: int, values) -> None:
    """手工写一个单声道 24-bit PCM WAV，验证读取路径。"""
    import wave

    with wave.open(path, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(3)
        wf.setframerate(sr)
        payload = bytearray()
        for x in values:
            q = max(-8388608, min(8388607, int(round(x * 8388608))))
            payload += struct.pack("<i", q)[:3]
        wf.writeframes(bytes(payload))


class TestIntervals(unittest.TestCase):
    def test_merge_overlap_adjacent_and_unsorted(self):
        merged = merge_intervals([(5, 7), (0, 3), (2, 4), (3, 6)])
        self.assertEqual(merged, [(0.0, 7.0)])

    def test_adjacent_touch_merges(self):
        self.assertEqual(merge_intervals([(0, 10), (10, 20)]), [(0.0, 20.0)])

    def test_disjoint_kept(self):
        self.assertEqual(merge_intervals([(0, 10), (11, 20)]), [(0.0, 10.0), (11.0, 20.0)])

    def test_empty_dropped(self):
        self.assertEqual(merge_intervals([(5, 5), (1, 2), (3, 1)]), [(1.0, 2.0)])


class TestFsmHysteresis(unittest.TestCase):
    def test_band_holds_and_short_pause_keeps_state(self):
        dt = 0.01
        levels = [0.0] * 35
        for k in range(0, 5):
            levels[k] = 0.5          # 连续 5 刻度达到进入阈值（confirm=5）
        for k in range(5, 7):
            levels[k] = 0.07         # 迟滞带（exit=0.05 < 0.07 < enter=0.1）
        for k in range(7, 10):
            levels[k] = 0.01         # 低于退出，仅 3 刻度 < hold=10
        levels[10] = 0.07            # 回到迟滞带 -> 倒计时取消
        for k in range(11, 21):
            levels[k] = 0.01         # 连续 10 刻度低于退出 -> 解除
        for k in range(21, 25):
            levels[k] = 0.5          # 仅 4 刻度，不够确认
        for k in range(25, 35):
            levels[k] = 0.5          # 重新确认（k=25 起第 5 个达标刻度在 k=25）

        intervals, onsets = _fsm(
            levels, dt=dt, enter_lin=0.1, exit_lin=0.05,
            confirm_ticks=5, hold_ticks=10,
        )
        # 第一次激活在 k=4；k=20 解除；第二次在 k=25 激活并持续到结尾
        self.assertEqual(intervals, [(4, 20), (25, 35)])
        self.assertEqual(onsets, [0, 21])

    def test_requires_enter_confirm(self):
        levels = [0.5] * 3 + [0.0] * 10
        intervals, _ = _fsm(levels, dt=0.01, enter_lin=0.1, exit_lin=0.05,
                            confirm_ticks=5, hold_ticks=3)
        self.assertEqual(intervals, [])


class TestOffsetMapping(unittest.TestCase):
    def test_positive_offset_adds_leading_silence(self):
        dlg = WavData(SR, [tone(16000, 440.0, 0.8)])
        gate = analyze_dialogue(
            dlg, out_frames=8000, offset_samples=int(0.5 * SR), sr=SR,
            block_ms=10.0, enter_db=-24, exit_db=-36,
            enter_confirm_sec=0.05, hold_sec=0.1,
        )
        self.assertEqual(len(gate.gate_intervals), 1)
        start_sample, _ = gate.gate_intervals[0]
        # 对白从输出 0.5s 才进入；确认 0.05s + 块网格，起点不应早于 0.5s
        self.assertGreaterEqual(start_sample, int(0.5 * SR) - gate.block_samples)

    def test_negative_offset_trims_head(self):
        # 对白前 0.2s 是响亮标记，之后才是主语段；offset=-0.8 把标记移出输出
        n = int(2.0 * SR)
        ch = tone(n, 880.0, 0.6, start=0, fade=80)
        main = tone(n, 170.0, 0.5, start=int(0.8 * SR), fade=160)
        for i in range(n):
            ch[i] += main[i]
        dlg = WavData(SR, [ch])
        gate = analyze_dialogue(
            dlg, out_frames=int(3.0 * SR), offset_samples=-int(0.8 * SR), sr=SR,
            block_ms=10.0, enter_db=-24, exit_db=-36,
            enter_confirm_sec=0.05, hold_sec=0.2,
        )
        # 输出 0s 对应对白 0.8s（主语段起点）；头部标记（0-0.2s）映射到 -0.8~-0.6s
        self.assertEqual(len(gate.gate_intervals), 1)
        start_sample, end_sample = gate.gate_intervals[0]
        self.assertLess(start_sample, int(0.4 * SR))
        self.assertGreater(end_sample, int(1.0 * SR))


class TestPlannerContinuityAndProtected(unittest.TestCase):
    D = 10 ** (-12 / 20)

    def test_mid_release_reversal_starts_from_actual_gain(self):
        n = int(5.0 * SR)
        g1 = (int(0.3 * SR), int(1.2 * SR))
        g2 = (int(1.5 * SR), int(3.0 * SR))
        auto = plan_automation(n, SR, [g1, g2], [], self.D, 0.10, 0.80)
        self.assertEqual(check_continuity(auto), [])

        reversal = None
        for i in range(len(auto.segments) - 1):
            a, b = auto.segments[i], auto.segments[i + 1]
            if a.kind == "release-ramp" and b.kind == "duck-ramp":
                if self.D + 0.05 < b.g0 < 0.98:
                    reversal = (a, b)
                    break
        self.assertIsNotNone(reversal, "应存在回升途中反向压低的接点")
        a, b = reversal
        self.assertAlmostEqual(a.g1, b.g0, places=12)
        self.assertEqual(a.n1, b.n0)
        # 接点处增益确实在中间值（既不是 D 也不是 1）
        self.assertTrue(self.D + 0.05 < b.g0 < 0.98)

    def test_protected_window_is_exact_one_and_edges_align(self):
        n = int(5.0 * SR)
        gate = [(int(0.5 * SR), int(4.0 * SR))]
        protected = [(int(2.0 * SR), int(2.6 * SR))]
        auto = plan_automation(n, SR, gate, protected, self.D, 0.20, 0.50)
        self.assertEqual(check_continuity(auto), [])

        a_s, b_s = protected[0]
        for t in (2.05, 2.2, 2.4, 2.59):
            self.assertAlmostEqual(auto.gain_at(int(t * SR)), 1.0, places=12,
                                   msg=f"t={t} 免压低区间内增益应为 1")
        # 起点边界帧增益为 1；结束边界后按 duck_time 降到 D
        self.assertAlmostEqual(auto.gain_at(a_s), 1.0, places=12)
        self.assertAlmostEqual(auto.gain_at(b_s), 1.0, places=12)
        self.assertAlmostEqual(auto.gain_at(b_s + int(0.20 * SR)), self.D, places=5)

        kinds = [(s.kind, s.n0, s.n1) for s in auto.segments if s.kind == "protected"]
        self.assertTrue(any(k == "protected" and n0 == a_s and n1 == b_s
                            for k, n0, n1 in kinds),
                        f"应有恰好覆盖免压低区间的 protected 段: {kinds}")

    def test_no_gate_means_full_gain(self):
        auto = plan_automation(int(2 * SR), SR, [], [], self.D, 0.2, 0.6)
        self.assertTrue(all(abs(auto.gain_at(n) - 1.0) < 1e-12 for n in range(0, auto.n, 100)))


class TestEndToEndPipeline(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = self.tmp.name

    def tearDown(self):
        self.tmp.cleanup()

    def _paths(self, name="case"):
        return {
            "dlg": os.path.join(self.dir, f"{name}_dialogue.wav"),
            "amb": os.path.join(self.dir, f"{name}_ambient.wav"),
            "out": os.path.join(self.dir, f"out_{name}"),
        }

    def test_clip_count_and_no_integer_wrap(self):
        p = self._paths("clip")
        # 满幅低频对白（峰值 ±1），底声为 0.6 幅度正弦
        dlg = array.array("d", [0.0]) * (2 * SR)
        per = 80
        for i in range(int(0.2 * SR), int(1.8 * SR)):
            dlg[i] = math.sin(2 * math.pi * i / per)
        amb_l = tone(2 * SR, 220.0, 0.6, fade=0)
        amb_r = tone(2 * SR, 220.0, 0.6, fade=0)
        write_wav_file(p["dlg"], SR, [dlg])
        write_wav_file(p["amb"], SR, [amb_l, amb_r])

        result = run_mix(
            dialogue_path=p["dlg"], ambient_path=p["amb"], outdir=p["out"],
            name="clip", duck_db=-12.0, enter_confirm_sec=0.05, hold_sec=0.1,
            duck_time_sec=0.1, release_time_sec=0.3, mode="both",
        )
        clip = result.report["clipping"]
        self.assertGreater(clip["affected_channel_samples"], 0)
        self.assertGreater(clip["mix_peak_linear"], 1.0)

        _sr, nch, raw = read_int16_samples(result.report["outputs"]["mix"])
        values = list(raw)
        self.assertEqual(nch, 2)
        self.assertTrue(all(-32768 <= v <= 32767 for v in values))
        self.assertTrue(any(v == 32767 or v == -32768 for v in values))
        # encode_int16 饱和语义
        self.assertEqual(encode_int16(1.5), 32767)
        self.assertEqual(encode_int16(-1.5), -32768)
        self.assertEqual(encode_int16(0.0), 0)

    def test_silent_dialogue_ambient_and_mix_identical_gain_path(self):
        p = self._paths("silent")
        amb = [tone(2 * SR, 330.0, 0.35, fade=200), tone(2 * SR, 330.0, 0.35, fade=200)]
        silence = [array.array("d", [0.0]) * (2 * SR)]
        write_wav_file(p["dlg"], SR, silence)
        write_wav_file(p["amb"], SR, amb)

        result = run_mix(
            dialogue_path=p["dlg"], ambient_path=p["amb"], outdir=p["out"],
            name="silent", mode="both",
        )
        r = result.report
        self.assertTrue(os.path.exists(r["outputs"]["ambient"]))
        self.assertTrue(os.path.exists(r["outputs"]["mix"]))
        _a, _ca, raw_amb = read_int16_samples(r["outputs"]["ambient"])
        _m, _cm, raw_mix = read_int16_samples(r["outputs"]["mix"])
        self.assertEqual(list(raw_amb), list(raw_mix))
        # 无对白 -> 增益恒 1
        self.assertEqual(len(r["gain_events"]), 1)
        self.assertAlmostEqual(r["gain_events"][0]["start_gain"], 1.0, places=12)

    def test_ambient_only_mode(self):
        p = self._paths("ambonly")
        write_wav_file(p["dlg"], SR, [tone(2 * SR, 200, 0.4)])
        write_wav_file(p["amb"], SR, [tone(2 * SR, 120, 0.2), tone(2 * SR, 120, 0.2)])
        result = run_mix(
            dialogue_path=p["dlg"], ambient_path=p["amb"], outdir=p["out"],
            name="ambonly", mode="ambient",
        )
        r = result.report
        self.assertIsNone(r["outputs"]["mix"])
        self.assertIsNotNone(r["outputs"]["ambient"])
        self.assertIsNone(r["clipping"]["output"])
        self.assertTrue(os.path.exists(r["outputs"]["review"]))

    def test_cli_smoke_and_bad_threshold(self):
        p = self._paths("cli")
        write_wav_file(p["dlg"], SR, [tone(2 * SR, 180, 0.5)])
        write_wav_file(p["amb"], SR, [tone(2 * SR, 90, 0.2), tone(2 * SR, 90, 0.2)])
        rc = cli_main([
            "--dialogue", p["dlg"], "--ambient", p["amb"], "--outdir", p["out"],
            "--name", "cli", "--protect", "0.5:0.9", "--mode", "both",
        ])
        self.assertEqual(rc, 0)
        self.assertTrue(os.path.exists(os.path.join(p["out"], "review.html")))
        self.assertTrue(os.path.exists(os.path.join(p["out"], "report.json")))

        rc_bad = cli_main([
            "--dialogue", p["dlg"], "--ambient", p["amb"], "--outdir", p["out"] + "2",
            "--enter-db", "-30", "--exit-db", "-20",
        ])
        self.assertEqual(rc_bad, 1)

        with self.assertRaises(SystemExit):
            cli_main(["--dialogue", p["dlg"], "--ambient", p["amb"],
                      "--outdir", p["out"] + "3", "--protect", "bad"])

    def test_sample_rate_mismatch_rejected(self):
        p = self._paths("sr")
        write_wav_file(p["dlg"], 16000, [tone(16000, 200, 0.4, sr=16000)])
        write_wav_file(p["amb"], SR, [tone(2 * SR, 100, 0.2), tone(2 * SR, 100, 0.2)])
        with self.assertRaises(ValueError):
            run_mix(dialogue_path=p["dlg"], ambient_path=p["amb"], outdir=p["out"])

    def test_read_24bit_pcm(self):
        path = os.path.join(self.dir, "p24.wav")
        vals = [0.0, 0.25, -0.5, 1.0, -1.0]
        write_pcm24(path, SR, vals)
        w = read_wav(path)
        self.assertEqual(w.sr, SR)
        self.assertEqual(w.nchannels, 1)
        for got, want in zip(w.channels[0], vals):
            self.assertAlmostEqual(got, want, delta=1.0 / 8388608)

    def test_review_html_contains_data_and_players(self):
        p = self._paths("html")
        write_wav_file(p["dlg"], SR, [tone(2 * SR, 180, 0.5)])
        write_wav_file(p["amb"], SR, [tone(2 * SR, 90, 0.2), tone(2 * SR, 90, 0.2)])
        result = run_mix(
            dialogue_path=p["dlg"], ambient_path=p["amb"], outdir=p["out"],
            name="html", mode="both",
        )
        with open(result.report["outputs"]["review"], encoding="utf-8") as fh:
            html = fh.read()
        self.assertIn("review-data", html)
        self.assertIn("timeline", html)
        self.assertIn("html_ambient.wav", html)
        self.assertIn("html_mix.wav", html)
        self.assertNotIn("__REVIEW_DATA_JSON__", html)


if __name__ == "__main__":
    unittest.main(verbosity=2)
