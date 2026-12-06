"""DSP 正确性测试: FFT 对朴素 DFT、频率估计、STFT 帧计数。"""

import cmath
import math
import unittest

from squeal import dsp


def naive_dft(x):
    n = len(x)
    return [
        sum(x[t] * cmath.exp(-2j * math.pi * k * t / n) for t in range(n))
        for k in range(n)
    ]


class FftTest(unittest.TestCase):
    def test_fft_matches_naive_dft(self):
        for n in (2, 8, 64, 1024):
            x = [math.sin(0.7 * i) + 0.3 * i / n for i in range(n)]
            got = dsp.fft([complex(v) for v in x])
            want = naive_dft(x)
            for a, b in zip(got, want):
                self.assertAlmostEqual(abs(a - b), 0.0, places=8)

    def test_real_fft_matches_full_fft_magnitudes(self):
        n = 256
        x = [math.sin(2 * math.pi * 7 * i / n) + 0.5 * math.cos(2 * math.pi * 33 * i / n)
             for i in range(n)]
        window = dsp.hann_window(n)
        got = dsp.real_fft_magnitudes(x, window)
        full = dsp.fft([complex(v * window[i]) for i, v in enumerate(x)])
        want = [abs(v) for v in full[: n // 2 + 1]]
        self.assertEqual(len(got), len(want))
        for a, b in zip(got, want):
            self.assertAlmostEqual(a, b, places=8)

    def test_non_power_of_two_rejected(self):
        with self.assertRaises(ValueError):
            dsp.fft([complex(0)] * 6)
        with self.assertRaises(ValueError):
            dsp.real_fft_magnitudes([0.0] * 6, dsp.hann_window(6))

    def test_parabolic_interpolation_direction(self):
        # 局部峰右侧邻居更高时插值峰右偏,左侧更高时左偏。
        mags = [1.0, 4.0, 5.0, 4.2, 1.0]
        self.assertGreater(dsp.parabolic_peak(mags, 2), 2.0)
        mags = [1.0, 4.2, 5.0, 4.0, 1.0]
        self.assertLess(dsp.parabolic_peak(mags, 2), 2.0)
        # 边界 bin 无法插值,原样返回。
        self.assertEqual(dsp.parabolic_peak([1.0, 2.0], 0), 0.0)

    def test_sine_peak_frequency_accuracy(self):
        sr, n = 48000, 4096
        f0 = 2513.7
        x = [math.sin(2 * math.pi * f0 * i / sr) for i in range(n)]
        mags = dsp.real_fft_magnitudes(x, dsp.hann_window(n))
        peak_bin = max(range(1, n // 2), key=lambda b: mags[b])
        refined = dsp.parabolic_peak(mags, peak_bin)
        est = refined * sr / n
        self.assertLess(abs(est - f0), sr / n * 0.25)  # 优于 1/4 个 bin

    def test_stft_frame_count_and_tail_pad(self):
        sr, nfft, hop = 100, 16, 4
        signal = [0.1] * 33
        frames = list(dsp.stft(signal, nfft, hop))
        self.assertEqual(len(frames), dsp.stft_frame_count(33, nfft, hop))
        self.assertEqual(len(frames), 9)  # 起点 0..32
        # 末帧只有 1 个真实样本,其余零填充。
        last = frames[-1]
        self.assertEqual(last[1], 32)
        self.assertEqual(last[2], 1)
        self.assertEqual(len(last[3]), nfft // 2 + 1)

    def test_dbfs_full_scale_sine_near_zero(self):
        sr, n = 48000, 4096
        x = [math.sin(2 * math.pi * 1000 * i / sr) for i in range(n)]
        mags = dsp.real_fft_magnitudes(x, dsp.hann_window(n))
        peak = max(mags)
        # Hann 主瓣泄漏使峰值比理想值低约 0.6 dB,1 dB 容差内即视为标定正确。
        self.assertAlmostEqual(dsp.magnitude_to_dbfs(peak, n), 0.0, delta=1.0)


if __name__ == "__main__":
    unittest.main()
