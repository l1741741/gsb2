import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from oscbench.controls import ParamTrack, Point, Spec, spec_from_dict  # noqa: E402
from oscbench.presets import preset_dict  # noqa: E402
from oscbench.synth import render_chunks, render_full, render_range  # noqa: E402


def make_sweep_spec(waveform="saw", n=4096, fs=48000):
    # 频率线性上扫，跨过 fs/(2*3)=8000 与 fs/(2*2)=12000 附近的边界
    ftr = ParamTrack(
        "frequency",
        [Point(0, 300.0, "linear"), Point(n, 13000.0, "linear")],
        n,
        lambda v, t: None,
    )
    atr = ParamTrack("amplitude", [Point(0, 0.0, "linear"), Point(256, 0.8, "hold"),
                                   Point(n - 256, 0.8, "linear"), Point(n, 0.0)], n)
    duty = None
    if waveform == "square":
        duty = ParamTrack(
            "duty",
            [Point(0, 0.5, "hold"), Point(n // 2, 0.02, "linear"),
             Point(n // 2 + 1, 0.98, "linear"), Point(n, 0.995)],
            n,
        )
    return Spec(name="tiny-sweep", fs=fs, n=n, waveform=waveform,
                frequency=ftr, amplitude=atr, duty=duty, phase0=0.0)


class TestSegmentEqualsFullSlice(unittest.TestCase):
    def check_mode(self, spec, mode):
        full = render_full(spec, mode)
        ranges = [(0, spec.n), (1, 100), (100, 137), (1000, 1000), (spec.n - 100, 100)]
        for start, length in ranges:
            if start + length > spec.n:
                continue
            seg = render_range(spec, mode, start, length)
            self.assertEqual(
                seg, full[start:start + length],
                msg=f"{spec.waveform}/{mode} 段 [{start},{start+length}) 与整段切片不一致",
            )

    def test_saw_segment_exact(self):
        self.check_mode(make_sweep_spec("saw"), "naive")
        self.check_mode(make_sweep_spec("saw"), "blep")

    def test_square_segment_exact(self):
        self.check_mode(make_sweep_spec("square"), "naive")
        self.check_mode(make_sweep_spec("square"), "blep")

    def test_real_preset_segment_exact(self):
        spec = spec_from_dict(preset_dict("sweep-boundary"))
        full_n = render_full(spec, "naive")
        full_b = render_full(spec, "blep")
        for start, length in [(48000, 24000), (96000, 8192), (182000, 10000)]:
            self.assertEqual(render_range(spec, "naive", start, length),
                             full_n[start:start + length])
            self.assertEqual(render_range(spec, "blep", start, length),
                             full_b[start:start + length])


class TestChunkInvariance(unittest.TestCase):
    def check_chunks(self, spec, mode):
        full = render_full(spec, mode)
        for chunk in (1, 2, 3, 7, 64, 257, 4096):
            if chunk > spec.n and chunk != 4096:
                continue
            cat = [v for block in render_chunks(spec, mode, chunk) for v in block]
            self.assertEqual(len(cat), spec.n)
            if mode == "naive":
                self.assertEqual(cat, full, msg=f"naive chunk={chunk} 拼接与整段不一致")
            else:
                max_err = max(abs(a - b) for a, b in zip(cat, full))
                self.assertLess(max_err, 1e-10, msg=f"blep chunk={chunk} 误差 {max_err}")

    def test_chunk_sizes_saw(self):
        self.check_chunks(make_sweep_spec("saw", n=2048), "naive")
        self.check_chunks(make_sweep_spec("saw", n=2048), "blep")

    def test_chunk_sizes_square(self):
        self.check_chunks(make_sweep_spec("square", n=2048), "naive")
        self.check_chunks(make_sweep_spec("square", n=2048), "blep")

    def test_chunk_stream_on_real_preset(self):
        spec = spec_from_dict(preset_dict("fixed-high"))
        full_b = render_full(spec, "blep")
        cat = [v for block in render_chunks(spec, "blep", 4096) for v in block]
        self.assertEqual(len(cat), spec.n)
        self.assertLess(max(abs(a - b) for a, b in zip(cat, full_b)), 1e-12)


class TestPhaseContinuity(unittest.TestCase):
    def test_sweep_has_no_nan_and_bounded(self):
        spec = make_sweep_spec("saw", n=8192)
        for mode in ("naive", "blep"):
            y = render_full(spec, mode)
            self.assertEqual(len(y), spec.n)
            self.assertTrue(all(v == v and abs(v) < 10 for v in y))
            # 相邻样本差有界：BLEP 不允许出现切换式跳变
            jumps = [abs(y[i + 1] - y[i]) for i in range(len(y) - 1)]
            self.assertLess(max(jumps), 2.5)

    def test_initial_phase_convention(self):
        # phase0=0 的恒定低频锯齿，前几个样本应为 -1 附近（p=0 -> 2p-1=-1）
        spec = make_sweep_spec("saw", n=2048)
        spec.phase0 = 0.0
        y = render_range(spec, "naive", 0, 4)
        self.assertAlmostEqual(y[0], 0.0 * spec.amplitude.value_at(0) * -1.0, places=12)
        # 自定义初相位 0.25 周期：第一样本锯齿值 = 2*0.25-1 = -0.5（振幅 0）
        spec2 = make_sweep_spec("saw", n=2048)
        spec2.phase0 = 0.25
        y2 = render_range(spec2, "naive", 0, 1, apply_amplitude=False)
        self.assertAlmostEqual(y2[0], -0.5, places=12)


if __name__ == "__main__":
    unittest.main(verbosity=2)
