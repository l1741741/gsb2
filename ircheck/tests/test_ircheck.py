# -*- coding: utf-8 -*-
"""ircheck 单元测试与端到端验证，标准库 unittest 运行：

    python -m unittest discover -s tests -v
"""

import math
import os
import shutil
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from ircheck import analysis, dsp, quality, report, sweep, wavio  # noqa: E402
from ircheck.cli import main as cli_main  # noqa: E402


class TestFft(unittest.TestCase):
    def test_radix2_matches_direct_dft(self):
        x = [math.sin(0.7 * i) + 0.3 * i / 32 for i in range(32)]
        fx = dsp.fft([complex(v) for v in x])
        # 暴力 DFT 参照
        expected = []
        n = len(x)
        for k in range(n):
            s = 0.0j
            for t, v in enumerate(x):
                s += v * math.e ** (-2j * math.pi * k * t / n)
            expected.append(s)
        for a, b in zip(fx, expected):
            self.assertAlmostEqual(abs(a - b), 0.0, places=8)

    def test_bluestein_arbitrary_length(self):
        x = [math.cos(0.3 * i) for i in range(37)]  # 非 2 的幂
        fx = dsp.fft([complex(v) for v in x])
        n = len(x)
        for k in (0, 5, 17, 36):
            s = sum(v * math.e ** (-2j * math.pi * k * t / n)
                    for t, v in enumerate(x))
            self.assertAlmostEqual(abs(fx[k] - s), 0.0, places=8)

    def test_ifft_roundtrip(self):
        x = [complex(math.sin(i * 0.5), math.cos(i * 0.2)) for i in range(64)]
        back = dsp.ifft(dsp.fft(x))
        for a, b in zip(x, back):
            self.assertAlmostEqual(abs(a - b), 0.0, places=10)

    def test_convolve_known_sequence(self):
        c = dsp.fft_convolve([1, 2, 3], [4, 5])
        self.assertEqual(c, [4, 13, 22, 15])


class TestWavRoundtrip(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_float32_multichannel_roundtrip(self):
        sr = 8000
        ch0 = [0.5 * math.sin(0.1 * i) for i in range(1000)]
        ch1 = [0.2 * math.cos(0.05 * i) for i in range(1000)]
        path = os.path.join(self.tmp, "x.wav")
        wavio.write_wav(path, [ch0, ch1], sr, fmt="float32")
        wf = wavio.read_wav(path)
        self.assertEqual(wf.sample_rate, sr)
        self.assertEqual(len(wf.channels), 2)
        self.assertTrue(wf.is_float)
        for a, b in zip(wf.channels[0], ch0):
            self.assertAlmostEqual(a, b, places=5)

    def test_pcm16_and_24bit_path(self):
        # 写 PCM16 回读；24-bit 解码用手工构造缓冲验证
        path = os.path.join(self.tmp, "p.wav")
        sig = [0.9 * math.sin(0.2 * i) for i in range(500)]
        wavio.write_wav(path, [sig], 8000, fmt="pcm16")
        wf = wavio.read_wav(path)
        self.assertFalse(wf.is_float)
        self.assertAlmostEqual(max(abs(v) for v in wf.channels[0]), 0.9, delta=0.01)

        raw24 = b"\x00\x00\x80" + b"\xff\xff\x7f"  # -2^23 与 +2^23-1
        ch = wavio._decode_pcm(raw24, 3, 2, 1)
        self.assertAlmostEqual(ch[0][0], -1.0, places=5)
        self.assertAlmostEqual(ch[0][1], 1.0 - 1 / 2 ** 23, places=5)

    def test_time_range_parser(self):
        self.assertEqual(wavio.split_time_range(None, 10.0), (0.0, 10.0))
        self.assertEqual(wavio.split_time_range("1.5-4.0", 10.0), (1.5, 4.0))
        self.assertEqual(
            wavio.split_time_range("00:01.0-00:03.5", 10.0), (1.0, 3.5)
        )
        with self.assertRaises(ValueError):
            wavio.split_time_range("5.0-2.0", 10.0)


class TestSweepDeconvolution(unittest.TestCase):
    def setUp(self):
        self.sr = 16000
        self.s = sweep.make_log_sweep(self.sr, 1.0, f0=40.0, f1=7000.0)
        self.inv = sweep.inverse_filter(self.s)

    def test_self_deconvolution_peak_at_ref_index(self):
        ir = sweep.deconvolve(self.s, self.inv)
        peak = dsp.peak_index(ir)
        self.assertEqual(peak, sweep.reference_peak_index(self.s))
        self.assertEqual(
            peak, dsp.next_pow2(2 * len(self.s) - 1))
        # 自反卷积应近似单位冲激
        self.assertGreater(abs(ir[peak]), 100.0 * dsp.rms(
            ir[peak + 100:peak + 1000]))

    def test_delay_maps_linearly_to_peak_shift(self):
        d = 123
        delayed = [0.0] * d + self.s
        ir = sweep.deconvolve(delayed, self.inv)
        peak = dsp.peak_index(ir)
        self.assertEqual(peak - sweep.reference_peak_index(self.s), d)

    def test_reflections_recovered_at_known_delays(self):
        ir_room = [0.0] * self.sr
        ir_room[0] = 1.0
        for delay, gain in ((0.012, 0.6), (0.047, 0.35)):
            ir_room[int(delay * self.sr)] = gain
        wet = dsp.fft_convolve(self.s, ir_room)
        ir = sweep.deconvolve(wet, self.inv)
        direct = analysis.find_direct_arrival(ir, self.sr)
        peaks = analysis.find_reflections(ir, direct, self.sr)
        delays_ms = [p.delay_after_direct_ms for p in peaks]
        self.assertTrue(any(abs(x - 12.0) < 1.0 for x in delays_ms), delays_ms)
        self.assertTrue(any(abs(x - 47.0) < 1.0 for x in delays_ms), delays_ms)

    def test_leading_silence_distinct_from_direct_delay(self):
        lead = int(0.05 * self.sr)
        # 前置段加入真实量级底噪（约 -40 dBFS），与满幅扫频形成阶跃
        lead_noise = [0.01 * math.sin(0.13 * i) for i in range(lead)]
        seg = lead_noise + self.s
        onset = analysis.find_onset(seg, self.sr)
        self.assertAlmostEqual(onset / self.sr, 0.05, delta=0.02)
        ir = sweep.deconvolve(seg, self.inv)
        direct = analysis.find_direct_arrival(ir, self.sr)
        # 前置静音同时体现为反卷积峰右移；两个量分别独立计量
        shift = (direct - sweep.reference_peak_index(self.s)) / self.sr
        self.assertAlmostEqual(shift, 0.05, delta=0.005)


class TestQuality(unittest.TestCase):
    def setUp(self):
        self.sr = 16000

    def test_clipping_detected(self):
        sig = [0.5 * math.sin(0.1 * i) for i in range(self.sr)]
        sig[100:110] = [1.0] * 10  # 平顶
        qc = quality.check_segment(sig, self.sr, True, 1.0)
        self.assertTrue(any(f.code == "clipping" for f in qc.flags))
        self.assertFalse(qc.trustworthy)

    def test_dropout_detected_with_file_timestamp(self):
        sig = [0.5 * math.sin(0.3 * i) for i in range(self.sr)]
        for i in range(int(0.4 * self.sr), int(0.5 * self.sr)):
            sig[i] = 0.0
        qc = quality.check_segment(
            sig, self.sr, True, 1.0, base_time=10.0)
        drop = [f for f in qc.flags if f.code == "dropout"]
        self.assertEqual(len(drop), 1)
        self.assertAlmostEqual(drop[0].start, 10.4, delta=0.03)

    def test_weak_signal_detected(self):
        sig = [0.001 * math.sin(0.2 * i) for i in range(self.sr)]
        qc = quality.check_segment(sig, self.sr, True, 1.0)
        self.assertTrue(any(f.code == "weak_signal" for f in qc.flags))

    def test_clean_segment_passes(self):
        sig = [0.4 * math.sin(0.2 * i) for i in range(self.sr)]
        qc = quality.check_segment(sig, self.sr, True, 1.0)
        self.assertTrue(qc.trustworthy)
        self.assertEqual(qc.worst_level, "ok")

    def test_low_ir_snr_flag(self):
        sr = self.sr
        ir = [0.0] * sr
        ir[100] = 1.0
        # 高底噪：SNR 远低于 20 dB
        for i in range(200, sr):
            ir[i] = 0.2 * math.sin(i)
        flag, snr, _ = quality.check_ir_snr(ir, 100, sr)
        self.assertLess(snr, quality.IR_SNR_LIMIT_DB)
        self.assertEqual(flag.code, "low_ir_snr")


class TestBandEnergy(unittest.TestCase):
    def test_band_energy_matches_time_domain(self):
        sr = 16000
        # 1 kHz 正弦 + 少量噪声
        sig = [math.sin(2 * math.pi * 1000 * i / sr)
               + 0.01 * math.sin(2 * math.pi * 300 * i / sr)
               for i in range(sr)]
        bands = analysis.band_energy_levels(sig, sr, 40.0, 7000.0)

        def band_at(target):
            return min(bands, key=lambda b: abs(b.f_center - target))

        # 1 kHz 标称频带应显著强于 250 Hz 带
        self.assertGreater(
            band_at(1000).level_db, band_at(250).level_db + 15.0)
        # 整个频带落在 [40, 7000] 内的才标记为带内
        self.assertTrue(all(b.in_sweep_band for b in bands
                            if b.f_low >= 40.0 and b.f_high <= 7000.0))
        self.assertTrue(any(not b.in_sweep_band for b in bands))

    def test_out_of_band_marked(self):
        sr = 16000
        sig = [0.1] * 4000
        bands = analysis.band_energy_levels(sig, sr, 500.0, 2000.0)
        out = [b for b in bands if not b.in_sweep_band]
        self.assertTrue(out)


class TestEndToEnd(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.fixture = os.path.join(self.tmp, "fixture")
        self.out = os.path.join(self.tmp, "out")
        cli_main([
            "synthesize", "--outdir", self.fixture,
            "--sample-rate", "16000", "--sweep-duration", "1.0",
        ])

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_synthesize_fixture_contents(self):
        names = set(os.listdir(self.fixture))
        self.assertIn("reference_sweep.wav", names)
        self.assertIn("field_fieldA.wav", names)
        self.assertIn("field_weak.wav", names)
        self.assertIn("field_clipped.wav", names)
        self.assertIn("ground_truth.json", names)

    def test_analyze_recovers_ground_truth_and_flags(self):
        # 参考取纯扫频段（0.200s 起）；现场段从前置静音起点开始、
        # 长度与扫频一致（1.0s），分别检验前置静音与相对参考延迟
        rc = cli_main([
            "analyze",
            "--reference", os.path.join(self.fixture, "reference_sweep.wav"),
            "--ref-range", "0.200-1.200",
            "--field-a", os.path.join(self.fixture, "field_fieldA.wav"),
            "--field-b", os.path.join(self.fixture, "field_fieldB.wav"),
            "--range", "0.0-1.155",
            "--range-b", "0.0-1.308",
            "--f0", "40", "--f1", "7000",
            "--outdir", self.out,
        ])
        self.assertEqual(rc, 0)
        names = set(os.listdir(self.out))
        for expect in ("summary.csv", "reflections.csv", "bands.csv",
                       "comparison.csv", "report.md", "parameters.json",
                       "ir_A_ch0.wav", "ir_B_ch0.wav",
                       "compare_ch0_ir.svg", "compare_ch0_bands.svg"):
            self.assertIn(expect, names)

        # 从 summary 验证：两路均可信；前置静音为夹具设定的 150/300 ms，
        # 而相对参考延迟（额外传播/链路延迟）分别接近 5/8 ms——
        # 两个量独立计量、数值明显不同，证明未被混为一谈
        import csv
        with open(os.path.join(self.out, "summary.csv"),
                  encoding="utf-8-sig") as fh:
            rows = list(csv.DictReader(fh))
        a = next(r for r in rows if r["file"] == "field_fieldA.wav"
                 and r["channel"] == "0")
        b = next(r for r in rows if r["file"] == "field_fieldB.wav"
                 and r["channel"] == "0")
        self.assertEqual(a["trustworthy"], "yes")
        # 前置静音 = 夹具设定的 150/300 ms（5ms 细帧分辨率，容差 15ms）
        self.assertAlmostEqual(float(a["leading_silence_s"]), 0.150, delta=0.015)
        self.assertAlmostEqual(float(b["leading_silence_s"]), 0.300, delta=0.015)
        # 直达延迟 = 夹具额外传播/链路延迟 5/8 ms；起始点检测为 5ms
        # 细帧量化，容差取两个细帧（0.01s），并验证它远小于前置静音
        self.assertAlmostEqual(float(a["latency_vs_ref_s"]), 0.005, delta=0.01)
        self.assertAlmostEqual(float(b["latency_vs_ref_s"]), 0.008, delta=0.01)
        # 两个量数值差一个数量级，证明确实未被混为一谈
        self.assertNotAlmostEqual(
            float(a["leading_silence_s"]), float(a["latency_vs_ref_s"]),
            delta=0.05)

        # 反射明细表应包含 12 ms 与 31 ms 附近的 A 路峰
        with open(os.path.join(self.out, "reflections.csv"),
                  encoding="utf-8-sig") as fh:
            refl = list(csv.DictReader(fh))
        a_delays = [float(r["delay_after_direct_ms"])
                    for r in refl if r["file"] == "field_fieldA.wav"
                    and r["channel"] == "0"]
        self.assertTrue(any(abs(x - 12.0) < 1.5 for x in a_delays), a_delays)
        self.assertTrue(any(abs(x - 31.0) < 1.5 for x in a_delays), a_delays)
        # 原文件时间 = 段起点(0) + 前置静音 + 直达延迟，
        # 直达声物理时刻约 0.155s，可回到文件坐标
        row = next(r for r in refl if r["peak_role"] == "direct"
                   and r["file"] == "field_fieldA.wav")
        self.assertAlmostEqual(
            float(row["time_file_s"]),
            float(row["time_segment_s"]), places=5)
        self.assertAlmostEqual(float(row["time_file_s"]), 0.155, delta=0.02)

    def test_weak_and_clipped_marked_untrustworthy(self):
        out2 = os.path.join(self.tmp, "out2")
        cli_main([
            "analyze",
            "--reference", os.path.join(self.fixture, "reference_sweep.wav"),
            "--ref-range", "0.200-1.200",
            "--field-a", os.path.join(self.fixture, "field_weak.wav"),
            "--field-b", os.path.join(self.fixture, "field_clipped.wav"),
            "--range", "0.0-1.102",
            "--f0", "40", "--f1", "7000",
            "--outdir", out2,
        ])
        import csv
        with open(os.path.join(out2, "summary.csv"),
                  encoding="utf-8-sig") as fh:
            rows = list(csv.DictReader(fh))
        for r in rows:
            self.assertEqual(r["trustworthy"], "no")
        codes = " ".join(r["qc_codes"] for r in rows)
        self.assertIn("weak_signal", codes)
        self.assertIn("clipping", codes)
        with open(os.path.join(out2, "report.md"), encoding="utf-8") as fh:
            md = fh.read()
        self.assertIn("不可信", md)
        self.assertIn("不得据此对话筒或房间差异下确定结论", md)

    def test_ir_wav_is_short_and_aligned(self):
        cli_main([
            "analyze",
            "--reference", os.path.join(self.fixture, "reference_sweep.wav"),
            "--ref-range", "0.200-1.200",
            "--field-a", os.path.join(self.fixture, "field_fieldA.wav"),
            "--field-b", os.path.join(self.fixture, "field_fieldB.wav"),
            "--range", "0.0-1.155", "--range-b", "0.0-1.308",
            "--f0", "40", "--f1", "7000",
            "--ir-duration", "0.5", "--outdir",
            os.path.join(self.tmp, "out3"),
        ])
        wf = wavio.read_wav(os.path.join(self.tmp, "out3", "ir_A_ch0.wav"))
        self.assertAlmostEqual(wf.duration, 0.5, delta=0.01)
        # 对齐后直达峰应位于第一个样本附近
        self.assertEqual(dsp.peak_index(wf.channels[0][:20]), 0)


if __name__ == "__main__":
    unittest.main()
