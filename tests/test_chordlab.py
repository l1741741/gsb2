"""ChordLab 单元与端到端测试（纯标准库 unittest）。

运行：
    python3 -m unittest discover -s tests -v
"""

from __future__ import annotations

import math
import os
import sys
import tempfile
import unittest
import wave

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from chordlab.fft import fft  # noqa: E402
from chordlab.notes import Tuning, midi_to_name, parse_note_name  # noqa: E402
from chordlab.verify import run_verification  # noqa: E402
from chordlab.wavio import read_wav, write_wav  # noqa: E402


class TestNotes(unittest.TestCase):
    def test_a4_reference_and_names(self):
        t = Tuning(a4=440.0, tune_cents=0.0)
        self.assertAlmostEqual(t.midi_to_freq(69), 440.0, places=6)
        self.assertAlmostEqual(t.midi_to_freq(60), 261.6256, places=3)
        self.assertEqual(midi_to_name(60), "C4")
        self.assertEqual(midi_to_name(48), "C3")
        self.assertEqual(midi_to_name(52), "E3")
        self.assertEqual(midi_to_name(55), "G3")
        self.assertEqual(parse_note_name("A4"), 69)
        self.assertEqual(parse_note_name("C#3"), 49)

    def test_tuning_offset_cents(self):
        t0 = Tuning(440.0, 0.0)
        t8 = Tuning(440.0, 8.0)
        # +100 cents 正好一个半音
        t100 = Tuning(440.0, 100.0)
        self.assertAlmostEqual(t100.a4_effective, 440.0 * 2 ** (1 / 12), places=4)
        self.assertGreater(t8.a4_effective, t0.a4_effective)
        # 偏移后 MIDI 69 的频率等于新的 A4
        self.assertAlmostEqual(t8.midi_to_freq(69), t8.a4_effective, places=6)


class TestFFT(unittest.TestCase):
    def test_matches_naive_dft_and_roundtrip(self):
        n = 64
        re = [math.sin(2 * math.pi * 3 * i / n) + 0.3 * math.cos(2 * math.pi * 7 * i / n)
              for i in range(n)]
        im = [0.0] * n
        r, i = fft(re, im)
        # 与朴素 DFT 比较几个 bin
        for k in (0, 3, 7, 32):
            dr = sum(re[t] * math.cos(2 * math.pi * k * t / n) for t in range(n))
            di = -sum(re[t] * math.sin(2 * math.pi * k * t / n) for t in range(n))
            self.assertAlmostEqual(r[k], dr, places=6)
            self.assertAlmostEqual(i[k], di, places=6)
        # 逆变换还原
        rr, ii = fft(r, i, inverse=True)
        for t in range(n):
            self.assertAlmostEqual(rr[t], re[t], places=8)
            self.assertAlmostEqual(ii[t], 0.0, places=8)


class TestWavIO(unittest.TestCase):
    def test_16bit_mono_roundtrip(self):
        with tempfile.TemporaryDirectory() as td:
            path = os.path.join(td, "t.wav")
            sr = 8000
            sig = [0.5 * math.sin(2 * math.pi * 440 * i / sr) for i in range(sr // 2)]
            write_wav(path, sig, sr)
            with wave.open(path, "rb") as wf:
                self.assertEqual(wf.getsampwidth(), 2)
                self.assertEqual(wf.getnchannels(), 1)
                self.assertEqual(wf.getframerate(), sr)
            data = read_wav(path)
            self.assertEqual(data.sample_rate, sr)
            self.assertEqual(len(data.samples), len(sig))
            self.assertAlmostEqual(data.samples[100], sig[100], delta=1 / 32768)


class TestDemoPipeline(unittest.TestCase):
    def test_full_verification_pass(self):
        with tempfile.TemporaryDirectory(prefix="chordlab-test-") as td:
            report = run_verification(os.path.join(td, "verify"))
            failed = [c for c in report["checks"] if not c["ok"]]
            for c in report["checks"]:
                print(f"[{'PASS' if c['ok'] else 'FAIL'}] {c['name']}: {c['detail']}")
            self.assertEqual(failed, [], "复核未全部通过: " +
                             "; ".join(f"{c['name']}({c['detail']})" for c in failed))


if __name__ == "__main__":
    unittest.main(verbosity=2)
