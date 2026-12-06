import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from oscbench.controls import ParamTrack, Point, Spec, spec_from_dict  # noqa: E402
from oscbench.fft import amplitude_spectrum, db  # noqa: E402
from oscbench.presets import preset_dict  # noqa: E402
from oscbench.spectrum import (  # noqa: E402
    amplitude_at_freq,
    boundary_crossings,
    expected_harmonics,
    fold_frequency,
)
from oscbench.synth import render_full  # noqa: E402


def constant_spec(f0, fs=48000, n=16384, waveform="saw", duty=0.5, amp=1.0):
    ftr = ParamTrack("frequency", [Point(0, float(f0), "hold"), Point(n, float(f0))], n)
    atr = ParamTrack("amplitude", [Point(0, float(amp)), Point(n, float(amp))], n)
    dtr = ParamTrack("duty", [Point(0, float(duty), "hold"), Point(n, float(duty))], n) if waveform == "square" else None
    return Spec(name="spec", fs=fs, n=n, waveform=waveform, frequency=ftr,
                amplitude=atr, duty=dtr)


class TestFoldMath(unittest.TestCase):
    def test_fold_positions(self):
        self.assertAlmostEqual(fold_frequency(48000, 44100), 3900.0)
        self.assertAlmostEqual(abs(fold_frequency(32000, 44100)), 12100.0)
        self.assertAlmostEqual(fold_frequency(48000, 48000), 0.0)  # 恰在采样率整数倍 -> 0
        self.assertAlmostEqual(fold_frequency(24000, 48000), 24000.0)  # Nyquist 映射到自身
        self.assertAlmostEqual(abs(fold_frequency(56000, 48000)), 8000.0)

    def test_expected_saw_coefficients(self):
        ex = expected_harmonics(8000, 44100, "saw")
        by_h = {e.h: e for e in ex}
        self.assertTrue(by_h[1].in_band_true)
        self.assertAlmostEqual(by_h[1].coefficient, 2 / (3.141592653589793))
        self.assertFalse(by_h[5].in_band_true)
        self.assertAlmostEqual(by_h[5].folded_hz, 4100.0)
        self.assertIn("5×8000=40000", by_h[5].fold_relation)

    def test_expected_square_odd_only_at_half_duty(self):
        ex = expected_harmonics(440, 48000, "square", duty=0.5)
        hs = {e.h for e in ex}
        self.assertIn(1, hs)
        self.assertIn(3, hs)
        self.assertNotIn(2, hs)  # 半占空比方波无偶次谐波
        h3 = next(e for e in ex if e.h == 3)
        self.assertAlmostEqual(h3.coefficient, 4 / (3 * 3.141592653589793), places=6)


class TestAliasAudibleComparison(unittest.TestCase):
    def test_fixed_high_naive_has_alias_blep_removes(self):
        spec = spec_from_dict(preset_dict("fixed-high"))
        naive = render_full(spec, "naive")
        blep = render_full(spec, "blep")
        # 与报告相同的稳定窗口
        seg_n = naive[27716:27716 + 32768]
        seg_b = blep[27716:27716 + 32768]
        fn, an = amplitude_spectrum(seg_n, spec.fs, 32768)
        fb, ab = amplitude_spectrum(seg_b, spec.fs, 32768)
        # 真谐波 8k/16k 两路都强且位置正确
        self.assertGreater(db(amplitude_at_freq(fn, an, 8000)), -12)
        self.assertGreater(db(amplitude_at_freq(fb, ab, 8000)), -12)
        self.assertGreater(db(amplitude_at_freq(fb, ab, 16000)), -18)
        # 落回可听带的 h=5 -> 4100、h=6 -> 3900：普通路明显，BLEP 路压低 25dB+
        for target in (4100.0, 3900.0):
            n_db = db(amplitude_at_freq(fn, an, target))
            b_db = db(amplitude_at_freq(fb, ab, target))
            self.assertGreater(n_db, -28, msg=f"普通路 {target} 折叠峰应可测，实际 {n_db}")
            self.assertLess(b_db, -45, msg=f"BLEP 路 {target} 残留过高 {b_db}")
            self.assertGreater(n_db - b_db, 25)

    def test_half_duty_square_spectrum(self):
        spec = constant_spec(440, 48000, 16384, "square", duty=0.5, amp=0.8)
        blep = render_full(spec, "blep")
        f, a = amplitude_spectrum(blep[:16384], 48000, 16384)
        # 奇次 1320 强；偶次 880 很弱
        self.assertGreater(db(amplitude_at_freq(f, a, 1320)), -14)
        self.assertLess(db(amplitude_at_freq(f, a, 880)), -45)
        # 近两端 duty 0.02 的窄脉冲：BLEP 限带重建有 Gibbs/核重叠过冲，
        # 信号有界（WAV 导出时由 PCM 量化器安全限幅），且不报错
        spec2 = constant_spec(440, 48000, 8192, "square", duty=0.02, amp=0.8)
        y = render_full(spec2, "blep")
        self.assertLessEqual(max(abs(v) for v in y), 1.5)
        y_naive = render_full(spec2, "naive")
        self.assertLessEqual(max(abs(v) for v in y_naive), 0.8 + 1e-12)


class TestBoundaryCrossings(unittest.TestCase):
    def test_sweep_boundary_samples(self):
        spec = spec_from_dict(preset_dict("sweep-boundary"))
        crosses = boundary_crossings(spec, max_h=12)
        by_h = {c["h"]: c for c in crosses}
        # h=3 边界 f0=24000/3=8000，恰在第一个线性段终点 t=96000（保持段起点）
        self.assertIn(3, by_h)
        self.assertEqual(by_h[3]["cross_sample"], 96000)
        self.assertAlmostEqual(by_h[3]["boundary_f0_hz"], 8000)
        # h=2 边界 f0=12000，在最后一段 8000->12500 内反解
        self.assertIn(2, by_h)
        self.assertAlmostEqual(by_h[2]["cross_sample"], 182933, delta=2)
        # 所有位置都在整段内且按采样递增
        samples = [c["cross_sample"] for c in crosses]
        self.assertEqual(samples, sorted(samples))
        self.assertTrue(all(0 <= k <= spec.n for k in samples))


if __name__ == "__main__":
    unittest.main(verbosity=2)
