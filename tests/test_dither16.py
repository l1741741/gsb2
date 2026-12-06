"""dither16 的标准库 unittest 测试：python3 -m unittest discover -s tests -v"""
import math
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from dither16.dither import (  # noqa: E402
    DEFAULT_SEED,
    Quantizer,
    parse_window,
    round_half_away,
    tpdf_dither,
    uniform01,
)
from dither16.analysis import fft_inplace  # noqa: E402
from dither16.fixture import build_fixture_interleaved, section_ranges, write_fixture  # noqa: E402
from dither16.pipeline import process_file  # noqa: E402
from dither16.wavio import read_s16_interleaved, read_wav_info  # noqa: E402


class TestDitherPrimitives(unittest.TestCase):
    def test_round_half_away(self):
        self.assertEqual(round_half_away(0.5), 1)
        self.assertEqual(round_half_away(-0.5), -1)
        self.assertEqual(round_half_away(0.4999), 0)
        self.assertEqual(round_half_away(-0.4999), 0)
        self.assertEqual(round_half_away(2.0), 2)

    def test_prng_pure_function_and_independent_channels(self):
        a = uniform01(123, 0, 1000, 0)
        b = uniform01(123, 0, 1000, 0)
        self.assertEqual(a, b)
        self.assertNotEqual(uniform01(123, 1, 1000, 0), a)
        self.assertNotEqual(uniform01(123, 0, 1001, 0), a)
        vals = [tpdf_dither(7, 0, i) for i in range(5000)]
        self.assertTrue(all(-1.0 <= v <= 1.0 for v in vals))
        # 两个 lane 共同决定 TPDF，序列不应退化
        self.assertNotEqual(tpdf_dither(7, 0, 0), tpdf_dither(7, 0, 1))

    def test_parse_window(self):
        self.assertEqual(parse_window(None, 1000, 48000), (0, 1000))
        self.assertEqual(parse_window("0:96000", 220800, 48000), (0, 96000))
        self.assertEqual(parse_window("1.0s:2.0s", 220800, 48000), (48000, 96000))
        self.assertEqual(parse_window("100ms:200ms", 220800, 48000), (4800, 9600))
        with self.assertRaises(ValueError):
            parse_window("10:5", 100, 48000)
        with self.assertRaises(ValueError):
            parse_window("0:99999", 100, 48000)


class TestQuantizerBlockInvariance(unittest.TestCase):
    def _signal(self, n_frames=2000, ch=2):
        # 确定性的 24 位码信号：低频正弦 + 小幅度衰减尾 + 直流
        xs = []
        for f in range(n_frames):
            for c in range(ch):
                base = int(0.9 * (1 << 23) * math.sin(2 * math.pi * 440 * f / 48000))
                tail = int(6 * 256 * math.exp(-3 * f / 48000 / 0.5) *
                           math.sin(2 * math.pi * 330 * f / 48000))
                xs.append(max(-(1 << 23), min((1 << 23) - 1, base + tail + c * 1000)))
        return xs

    def test_partition_invariance_all_modes(self):
        xs = self._signal()
        n_frames = len(xs) // 2
        for mode in ("trunc", "round", "tpdf", "efb"):
            whole = Quantizer(2, mode=mode, seed=DEFAULT_SEED)
            ref = []
            for f in range(n_frames):
                for c in range(2):
                    y, _, _ = whole.process(xs[f * 2 + c], c, f)
                    ref.append(y)

            for block in (1, 3, 7, 64):
                q = Quantizer(2, mode=mode, seed=DEFAULT_SEED)
                got = []
                for start in range(0, n_frames, block):
                    for f in range(start, min(start + block, n_frames)):
                        for c in range(2):
                            y, _, _ = q.process(xs[f * 2 + c], c, f)
                            got.append(y)
                self.assertEqual(got, ref, f"{mode} block={block} 不一致")
                # EFB 状态必须跨块连续：分块驱动结束后状态应与整段一致
                if mode == "efb":
                    self.assertEqual(
                        [s.feedback for s in q.states],
                        [s.feedback for s in whole.states],
                    )

    def test_efb_channels_do_not_cross(self):
        # 量化器 A：左声道给大信号、右声道恒零；
        # 量化器 B：左右都恒零。右声道的输出与反馈状态必须逐样本相同，
        # 即左声道的 EFB 状态/信号绝不串到右声道。
        q_a = Quantizer(2, mode="efb", seed=1)
        q_b = Quantizer(2, mode="efb", seed=1)
        right_a, right_b = [], []
        for f in range(1000):
            q_a.process((1 << 22) if f % 2 else -(1 << 22), 0, f)
            ya, _, _ = q_a.process(0, 1, f)
            q_b.process(0, 0, f)  # B 的左声道同样零输入（其抖动序列独立）
            yb2, _, _ = q_b.process(0, 1, f)
            right_a.append(ya)
            right_b.append(yb2)
        self.assertEqual(right_a, right_b)
        self.assertEqual(q_a.states[1].feedback, q_b.states[1].feedback)
        self.assertEqual(q_a.clipped[1], 0)
        # 左声道自己的大信号确实可能削顶，且状态与右声道不同
        self.assertNotEqual(q_a.states[0].feedback, q_a.states[1].feedback)

    def test_saturation_counts(self):
        q = Quantizer(1, mode="round", seed=1)
        # 超过 16 位正满幅舍入阈值的 24 位码
        y, e, clipped = q.process(8_388_607, 0, 0)
        self.assertEqual(y, 32767)
        self.assertTrue(clipped)
        self.assertEqual(q.clipped[0], 1)
        # 负满幅 -2^23 正好映射 -32768，不削顶
        y2, _, clipped2 = q.process(-(1 << 23), 0, 1)
        self.assertEqual(y2, -32768)
        self.assertFalse(clipped2)


class TestFFT(unittest.TestCase):
    def test_fft_matches_dft(self):
        n = 64
        re = [math.cos(2 * math.pi * 3 * i / n) for i in range(n)]
        im = [0.0] * n
        fft_inplace(re, im)
        for k in range(n):
            sr = sum(math.cos(2 * math.pi * k * i / n) *
                     math.cos(2 * math.pi * 3 * i / n) for i in range(n))
            si = sum(-math.sin(2 * math.pi * k * i / n) *
                     math.cos(2 * math.pi * 3 * i / n) for i in range(n))
            self.assertAlmostEqual(re[k], sr, places=8)
            self.assertAlmostEqual(im[k], si, places=8)


class TestFixtureAndPipeline(unittest.TestCase):
    def test_fixture_structure(self):
        samples = build_fixture_interleaved(48000)
        sec = section_ranges(48000)
        self.assertEqual(len(samples), sec["total_frames"] * 2)
        # 静音段全零
        s, e = sec["silence"]["start_frame"], sec["silence"]["end_frame"]
        self.assertTrue(all(v == 0 for v in samples[2 * s:2 * e]))
        # right_full 段左声道零、右声道非零且有接近满幅码
        rs, re_ = sec["right_full"]["start_frame"], sec["right_full"]["end_frame"]
        left_seg = samples[2 * rs:2 * re_:2]
        right_seg = samples[2 * rs + 1:2 * re_:2]
        self.assertTrue(all(v == 0 for v in left_seg))
        self.assertTrue(any(abs(v) > (1 << 22) for v in right_seg))

    def test_end_to_end_block_invariance_on_disk(self):
        with tempfile.TemporaryDirectory(dir=os.environ.get("TMPDIR")) as td:
            fx = os.path.join(td, "fx.wav")
            write_fixture(fx, 48000)
            info = read_wav_info(fx)
            self.assertEqual((info.channels, info.sampwidth, info.frames), (2, 3, 220800))
            p1 = os.path.join(td, "a.wav")
            p2 = os.path.join(td, "b.wav")
            process_file(fx, "tpdf", seed=99, block_size=1, out_wav_path=p1,
                         analyze_bands=False)
            process_file(fx, "tpdf", seed=99, block_size=4096, out_wav_path=p2,
                         analyze_bands=False)
            self.assertEqual(read_s16_interleaved(p1), read_s16_interleaved(p2))


if __name__ == "__main__":
    unittest.main(verbosity=2)
