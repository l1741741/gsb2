"""spatial_audio 的单元测试，仅使用标准库。

直接运行：``python3 spatial_audio/tests/test_spatial_audio.py``
或：``python3 -m unittest discover -s spatial_audio/tests -t .``
"""

import json
import math
import os
import struct
import sys
import tempfile
import unittest
import wave

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..")))

from spatial_audio.angles import unwrap_degrees, wrap_pi  # noqa: E402
from spatial_audio.cli import main as cli_main  # noqa: E402
from spatial_audio.config import HeadingPoint, SceneConfig, SourceSpec  # noqa: E402
from spatial_audio.headings import HeadingTable  # noqa: E402
from spatial_audio.render import render_scene  # noqa: E402
from spatial_audio.wavio import read_mono_wav, write_stereo_wav  # noqa: E402

SR = 48000
MAX_ITD_S = 0.00065
MAX_ITD_SAMPLES = MAX_ITD_S * SR  # 31.2 个采样（非整数）


def write_wav(path, samples, sample_rate=SR):
    frames = bytearray()
    for sample in samples:
        integer = int(round(max(-1.0, min(1.0, sample)) * 32767.0))
        frames.extend(struct.pack("<h", integer))
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(bytes(frames))


def write_stereo_file(path, pairs, sample_rate=SR):
    frames = bytearray()
    for left, right in pairs:
        frames.extend(struct.pack("<h", int(round(max(-1, min(1, left)) * 32767))))
        frames.extend(struct.pack("<h", int(round(max(-1, min(1, right)) * 32767))))
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(2)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(bytes(frames))


def read_stereo_wav(path):
    with wave.open(str(path), "rb") as wf:
        assert wf.getnchannels() == 2
        raw = wf.readframes(wf.getnframes())
    values = struct.unpack("<%dh" % (len(raw) // 2), raw)
    left = [v / 32768.0 for v in values[0::2]]
    right = [v / 32768.0 for v in values[1::2]]
    return left, right, wf.getframerate()


def make_config(tmpdir, sources_data, headings=((0.0, 0.0),),
                output_seconds=1.0, **kwargs):
    """sources_data: (name, samples, azimuth, distance, gain_db, offset_s)。"""
    specs = []
    for index, item in enumerate(sources_data):
        name, samples, azimuth, distance = item[0], item[1], item[2], item[3]
        gain_db = item[4] if len(item) > 4 else 0.0
        offset = item[5] if len(item) > 5 else 0.0
        # 全局唯一文件名，避免多个 config 的同名素材互相覆盖。
        token = make_config._counter
        make_config._counter += 1
        path = os.path.join(tmpdir, f"src_{token}_{index}_{name}.wav")
        write_wav(path, samples)
        specs.append(SourceSpec(
            name=name, wav_path=path, azimuth_deg=azimuth,
            distance_m=distance, gain_db=gain_db, offset_seconds=offset,
        ))
    return SceneConfig(
        sample_rate=SR,
        output_seconds=output_seconds,
        sources=specs,
        heading_points=[HeadingPoint(t, a) for t, a in headings],
        base_dir=tmpdir,
        max_itd_seconds=MAX_ITD_S,
        **kwargs,
    )


make_config._counter = 0


def impulse_wav(count=200, at=0, amplitude=0.5):
    samples = [0.0] * count
    samples[at] = amplitude
    return samples


class AngleTests(unittest.TestCase):

    def test_wrap_pi(self):
        self.assertEqual(wrap_pi(0.0), 0.0)
        self.assertEqual(wrap_pi(180.0), 180.0)
        self.assertEqual(wrap_pi(-180.0), 180.0)
        self.assertAlmostEqual(wrap_pi(190.0), -170.0)
        self.assertAlmostEqual(wrap_pi(450.0), 90.0)
        self.assertAlmostEqual(wrap_pi(-370.0), -10.0)

    def test_unwrap_takes_short_arc(self):
        self.assertEqual(unwrap_degrees([170.0, -170.0]), [170.0, 190.0])
        self.assertEqual(unwrap_degrees([-170.0, 170.0]), [-170.0, -190.0])
        self.assertEqual(unwrap_degrees([10.0, 20.0]), [10.0, 20.0])


class HeadingTableTests(unittest.TestCase):

    def test_hold_endpoints_and_interpolate(self):
        table = HeadingTable([(0.0, 0.0), (1.0, 90.0), (2.0, 90.0)])
        self.assertEqual(table.heading_at(-1.0), 0.0)      # 首条之前保持
        self.assertEqual(table.heading_at(0.0), 0.0)
        self.assertAlmostEqual(table.heading_at(0.5), 45.0)
        self.assertEqual(table.heading_at(2.0), 90.0)
        self.assertEqual(table.heading_at(5.0), 90.0)      # 末条之后保持

    def test_short_arc_across_boundary(self):
        table = HeadingTable([(0.0, 170.0), (1.0, -170.0)])
        # 中点应走到 180°（短弧 20°），而不是原路绕回 0°。
        self.assertAlmostEqual(wrap_pi(table.heading_at(0.5)), 180.0)
        self.assertAlmostEqual(table.heading_at(0.25), 175.0)

    def test_unsorted_input_gets_sorted(self):
        table = HeadingTable([(1.0, 90.0), (0.0, 0.0)])
        self.assertAlmostEqual(table.heading_at(0.5), 45.0)

    def test_duplicate_timestamp_rejected(self):
        with self.assertRaises(ValueError):
            HeadingTable([(0.0, 0.0), (0.0, 10.0)])


class WavIoTests(unittest.TestCase):

    def test_roundtrip_16bit(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "a.wav")
            samples = [0.0, 0.25, -0.5, 0.999, -0.999]
            write_wav(path, samples)
            loaded, rate = read_mono_wav(path)
            self.assertEqual(rate, SR)
            self.assertEqual(len(loaded), len(samples))
            for original, decoded in zip(samples, loaded):
                self.assertAlmostEqual(original, decoded, delta=2 / 32767)

    def test_stereo_write_and_clipping_stats(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "s.wav")
            stats = write_stereo_wav(
                path, [0.5, 1.5, -1.2], [0.0, 0.5, -0.5], SR
            )
            self.assertAlmostEqual(stats["peak_amplitude"], 1.5)
            self.assertEqual(stats["clipped_samples"], 2)
            left, right, rate = read_stereo_wav(path)
            self.assertEqual(rate, SR)
            self.assertEqual(len(left), 3)
            self.assertAlmostEqual(left[1], 1.0, delta=1 / 32767)

    def test_stereo_source_rejected(self):
        from spatial_audio.wavio import WavFormatError
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "stereo.wav")
            write_stereo_file(path, [(0.1, 0.2)])
            with self.assertRaises(WavFormatError):
                read_mono_wav(path)

    def test_pcm_widths_8_24_32(self):
        cases = [
            (1, lambda v: int(round((v + 1) * 128)),
             lambda raw: raw[0] - 128, 128.0),
            (3, lambda v: int(round(v * 8388607)),
             lambda raw: int.from_bytes(raw, "little", signed=True), 8388608.0),
            (4, lambda v: int(round(v * 2147483647)),
             lambda raw: int.from_bytes(raw, "little", signed=True),
             2147483648.0),
        ]
        originals = [0.0, 0.5, -0.75, 0.99, -0.99]
        with tempfile.TemporaryDirectory() as tmp:
            for width, encode, decode, scale in cases:
                path = os.path.join(tmp, f"w{width}.wav")
                frames = bytearray()
                for value in originals:
                    frames.extend(encode(value).to_bytes(width, "little",
                                                         signed=(width != 1)))
                with wave.open(path, "wb") as wf:
                    wf.setnchannels(1)
                    wf.setsampwidth(width)
                    wf.setframerate(SR)
                    wf.writeframes(bytes(frames))
                loaded, rate = read_mono_wav(path)
                self.assertEqual(rate, SR)
                self.assertEqual(len(loaded), len(originals))
                for original, decoded in zip(originals, loaded):
                    self.assertAlmostEqual(original, decoded,
                                           delta=2.0 / scale)

    def test_write_24bit_stereo(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "s24.wav")
            stats = write_stereo_wav(
                path, [0.25, -0.25], [0.5, -0.5], SR, sample_width=3
            )
            self.assertEqual(stats["sample_width_bits"], 24)
            self.assertEqual(stats["clipped_samples"], 0)
            with wave.open(path, "rb") as wf:
                self.assertEqual(wf.getsampwidth(), 3)
                self.assertEqual(wf.getnchannels(), 2)
                raw = wf.readframes(wf.getnframes())
            first_l = int.from_bytes(raw[0:3], "little", signed=True) / 8388608.0
            self.assertAlmostEqual(first_l, 0.25, delta=2 / 8388608.0)


class RenderingTests(unittest.TestCase):

    def test_output_length_and_silence_padding(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(
                tmp,
                [("a", impulse_wav(100), 0.0, 1.0, 0.0, 0.9)],
                output_seconds=1.0,
            )
            result = render_scene(config)
            self.assertEqual(len(result.left), SR)
            self.assertEqual(len(result.right), SR)
            report = result.source_reports[0]
            # 偏移 0.9s、素材 100 采样：末尾在长输出里被静音包围。
            self.assertEqual(report.audible_start_sample, int(0.9 * SR))
            self.assertEqual(report.audible_end_sample, int(0.9 * SR) + 100)
            self.assertTrue(all(v == 0.0 for v in result.left[: int(0.9 * SR)]))

    def test_left_right_swap(self):
        with tempfile.TemporaryDirectory() as tmp:
            pulse = impulse_wav(200, at=0, amplitude=0.5)
            # 每路单独渲染，避免多路叠加掩盖声像方向。
            cfg_left = make_config(tmp, [("left", pulse, -90.0, 1.0)])
            r_left = render_scene(cfg_left)
            cfg_right = make_config(tmp, [("right", pulse, 90.0, 1.0)])
            r_right = render_scene(cfg_right)

            # 正侧方对侧耳增益为零：左源右耳全程静音，右源左耳全程静音。
            self.assertTrue(all(v == 0.0 for v in r_left.right))
            self.assertTrue(all(v == 0.0 for v in r_right.left))
            # 同侧耳有能量，且左右两路的主导声道严格对换。
            self.assertGreater(sum(v * v for v in r_left.left), 0.0)
            self.assertGreater(sum(v * v for v in r_right.right), 0.0)
            # 镜像方位给出镜像波形：右源右耳 == 左源左耳。
            self.assertEqual(r_right.right, r_left.left)

    def test_front_is_symmetric(self):
        with tempfile.TemporaryDirectory() as tmp:
            tone = [0.5 * math.sin(2 * math.pi * 440 * n / SR)
                    for n in range(SR // 4)]
            config = make_config(tmp, [("front", tone, 0.0, 1.0)])
            result = render_scene(config)
            for left, right in zip(result.left, result.right):
                # 正前两耳对称、零 ITD；三角运算残留允许 1e-15 级误差。
                self.assertAlmostEqual(left, right, delta=1e-12)

    def test_rear_boundary_equivalence_and_symmetry(self):
        with tempfile.TemporaryDirectory() as tmp:
            pulse = impulse_wav(200)
            cfg_plus = make_config(tmp, [("p", pulse, 180.0, 1.0)])
            cfg_minus = make_config(tmp, [("p", pulse, -180.0, 1.0)])
            r_plus = render_scene(cfg_plus)
            r_minus = render_scene(cfg_minus)
            for a, b in zip(r_plus.left, r_minus.left):
                self.assertAlmostEqual(a, b, delta=1e-12)
            for a, b in zip(r_plus.right, r_minus.right):
                self.assertAlmostEqual(a, b, delta=1e-12)
            # 正后方两耳同样对称。
            for left, right in zip(r_plus.left, r_plus.right):
                self.assertAlmostEqual(left, right, delta=1e-12)

    def test_fractional_sample_delay(self):
        with tempfile.TemporaryDirectory() as tmp:
            amplitude = 0.5
            pulse = impulse_wav(400, at=0, amplitude=amplitude)
            # 45° 右侧：左耳延迟 D*sin45 = 31.2*0.7071 ≈ 22.06 采样。
            config = make_config(tmp, [("p", pulse, 45.0, 1.0)])
            result = render_scene(config)
            delay = MAX_ITD_SAMPLES * math.sin(math.radians(45.0))
            first = int(math.ceil(delay))  # 23
            self.assertEqual(result.left[first - 1], 0.0)
            # n=23 时小数位置 0.94，线性插值取 0.06*脉冲。
            fraction = first - delay
            expected = (1.0 - fraction) * amplitude
            # 左耳 ILD 增益（半角等功率公式）。
            sin_a = math.sin(math.radians(45.0))
            gain_l = math.sqrt(max(0.0, 1.0 - sin_a))
            self.assertAlmostEqual(result.left[first], expected * gain_l,
                                   delta=1e-12)
            # 右耳无延迟，n=0 即到。
            gain_r = math.sqrt(max(0.0, 1.0 + sin_a))
            self.assertAlmostEqual(result.right[0], amplitude * gain_r,
                                   delta=1e-12)

    def test_fractional_offset_uses_interpolation(self):
        with tempfile.TemporaryDirectory() as tmp:
            # 0.5 个采样的非整数偏移：n=0 时 base=-0.5（静音），
            # n=1 时 base=0.5，应对 s[0]、s[1] 做线性插值。
            ramp = [0.2, 0.8] + [0.0] * 50
            config = make_config(tmp, [
                ("ramp", ramp, 0.0, 1.0, 0.0, 0.5 / SR),
            ])
            result = render_scene(config)
            self.assertEqual(result.left[0], 0.0)
            # 16 位 WAV 量化后插值，误差在一个量化级内。
            self.assertAlmostEqual(result.left[1], 0.5, delta=2 / 32767)
            self.assertAlmostEqual(result.right[1], 0.5, delta=2 / 32767)

    def test_no_wraparound_reads(self):
        with tempfile.TemporaryDirectory() as tmp:
            # 脉冲只在素材开头；若延迟/偏移处理回绕，素材结束后会再次出现。
            pulse = impulse_wav(100, at=0)
            config = make_config(tmp, [
                ("p", pulse, 45.0, 1.0, 0.0, 0.0),
            ], output_seconds=1.0)
            result = render_scene(config)
            tail_start = 100 + int(math.ceil(MAX_ITD_SAMPLES)) + 2
            self.assertTrue(all(v == 0.0 for v in result.left[tail_start:]))
            self.assertTrue(all(v == 0.0 for v in result.right[tail_start:]))

    def test_negative_offset_and_truncation(self):
        with tempfile.TemporaryDirectory() as tmp:
            # 完全落在输出之前：全程静音，区间为空。
            config = make_config(tmp, [
                ("early", impulse_wav(100), 0.0, 1.0, 0.0, -0.5),
            ], output_seconds=1.0)
            result = render_scene(config)
            report = result.source_reports[0]
            self.assertEqual((report.audible_start_sample,
                              report.audible_end_sample), (0, 0))
            self.assertTrue(all(v == 0.0 for v in result.left))

            # 负偏移但部分进入输出：素材前 2400 个采样被截，脉冲在 2450
            # 处对应输出 n=50（n=base+offset），n=0 起即有素材尾部发声。
            config2 = make_config(tmp, [
                ("partial", impulse_wav(2500, at=2450), 0.0, 1.0, 0.0, -0.05),
            ], output_seconds=1.0)
            r2 = render_scene(config2)
            self.assertEqual(r2.source_reports[0].audible_start_sample, 0)
            self.assertGreater(max(abs(v) for v in r2.left), 0.0)
            # 脉冲精确出现在 n=50。
            self.assertEqual(r2.left[49], 0.0)
            self.assertGreater(r2.left[50], 0.0)

            # 素材越过输出结尾：尾部被截。
            long_tone = [0.5] * SR
            config3 = make_config(tmp, [
                ("long", long_tone, 0.0, 1.0, 0.0, 0.9),
            ], output_seconds=1.0)
            r3 = render_scene(config3)
            self.assertEqual(r3.source_reports[0].audible_end_sample, SR)
            self.assertGreater(abs(r3.left[-1]), 0.0)

    def test_clipping_detection_and_attenuation(self):
        with tempfile.TemporaryDirectory() as tmp:
            # 两路同相满刻度正前正弦，正前单路增益为 1.0，叠加峰值约 2.0。
            tone = [math.sin(2 * math.pi * 440 * n / SR)
                    for n in range(SR // 2)]
            config = make_config(tmp, [
                ("a", tone, 0.0, 1.0), ("b", tone, 0.0, 1.0),
            ])
            result = render_scene(config)
            self.assertGreater(result.pre_master_peak, 1.99)
            self.assertGreater(result.pre_master_clipped_samples, 0)
            self.assertTrue(result.pre_master_clipped_samples <= SR)

            # 整体衰减约 6 dB 后不再削顶。
            config_atten = make_config(tmp, [
                ("a", tone, 0.0, 1.0), ("b", tone, 0.0, 1.0),
            ], master_gain_db=-6.0206)
            r_atten = render_scene(config_atten)
            self.assertLessEqual(r_atten.pre_master_peak *
                                 r_atten.applied_master_gain, 1.0 + 1e-9)

            # 自动归一化同样压回满刻度以内。
            config_norm = make_config(tmp, [
                ("a", tone, 0.0, 1.0), ("b", tone, 0.0, 1.0),
            ], normalize=True)
            r_norm = render_scene(config_norm)
            self.assertTrue(r_norm.normalized)
            post_peak = max(max(abs(v) for v in r_norm.left),
                            max(abs(v) for v in r_norm.right))
            self.assertAlmostEqual(post_peak, 1.0, delta=1e-9)

    def test_continuous_change_during_rotation(self):
        with tempfile.TemporaryDirectory() as tmp:
            # 素材覆盖整段输出，保证 CSV 能采到跨 ±180° 的时刻。
            tone = [0.5] * SR
            # 头部在 1 秒内从 +170° 扫到 -170°，跨越 ±180°。
            config = make_config(tmp, [
                ("tone", tone, 0.0, 1.0),
            ], headings=((0.0, 170.0), (1.0, -170.0)),
                output_seconds=1.0)
            result = render_scene(config, report_dir=tmp, report_stride=1)
            csv_path = result.source_reports[0].csv_path
            with open(csv_path, encoding="utf-8") as handle:
                lines = handle.read().splitlines()[1:]
            gains_l, gains_r, itds, angles = [], [], [], []
            for line in lines:
                fields = line.split(",")
                angles.append(float(fields[2]))
                itds.append(float(fields[3]))
                gains_l.append(float(fields[4]))
                gains_r.append(float(fields[5]))
            # 逐采样相邻差必须极小：没有按段硬切换，跨边界也连续。
            for series in (gains_l, gains_r, itds):
                jumps = [abs(series[i] - series[i - 1])
                         for i in range(1, len(series))]
                # 头部每秒转 20°，逐采样变化量约 5.7e-6，远小于任何分段
                # 硬切换（后者量级为 O(1)）；用 1e-4 同时容纳正常连续变化。
                self.assertLess(max(jumps), 1e-4)
            # 相对角在折叠处发生数值跳变，但耳间参数不受影响（已由上面保证）。
            self.assertTrue(any(abs(angles[i] - angles[i - 1]) > 100.0
                                for i in range(1, len(angles))))

    def test_distance_only_affects_own_source(self):
        with tempfile.TemporaryDirectory() as tmp:
            pulse = impulse_wav(50)
            config = make_config(tmp, [
                ("near", pulse, 0.0, 1.0),
                ("far", pulse, 0.0, 2.0),
            ])
            result = render_scene(config)
            near_report, far_report = result.source_reports
            self.assertAlmostEqual(
                near_report.ear_gain_max / far_report.ear_gain_max, 2.0
            )

    def test_gain_db(self):
        with tempfile.TemporaryDirectory() as tmp:
            pulse = impulse_wav(50)
            config = make_config(tmp, [("q", pulse, 0.0, 1.0, -6.0206)])
            result = render_scene(config)
            self.assertAlmostEqual(
                result.source_reports[0].ear_gain_max, 0.5, delta=1e-6
            )

    def test_azimuth_beyond_one_turn(self):
        with tempfile.TemporaryDirectory() as tmp:
            pulse = impulse_wav(50)
            cfg_a = make_config(tmp, [("a", pulse, 90.0, 1.0)])
            cfg_b = make_config(tmp, [("b", pulse, 450.0, 1.0)])
            r_a = render_scene(cfg_a)
            r_b = render_scene(cfg_b)
            self.assertEqual(r_a.left, r_b.left)
            self.assertEqual(r_a.right, r_b.right)

    def test_sample_rate_mismatch_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "slow.wav")
            write_wav(path, [0.1] * 100, sample_rate=24000)
            config = SceneConfig(
                sample_rate=SR, output_seconds=1.0,
                sources=[SourceSpec("slow", path, 0.0, 1.0)],
                heading_points=[HeadingPoint(0.0, 0.0)],
                base_dir=tmp,
            )
            with self.assertRaises(ValueError):
                render_scene(config)

    def test_csv_report_is_written(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(tmp, [
                ("p", impulse_wav(50), 30.0, 1.5, -2.0, 0.1),
            ], output_seconds=0.5)
            result = render_scene(config, report_dir=tmp, report_stride=100)
            csv_path = result.source_reports[0].csv_path
            self.assertTrue(os.path.exists(csv_path))
            with open(csv_path, encoding="utf-8") as handle:
                header = handle.readline().strip().split(",")
            self.assertEqual(header, [
                "sample", "time_seconds", "relative_angle_deg", "itd_seconds",
                "gain_left", "gain_right", "delay_left_samples",
                "delay_right_samples",
            ])


class DemoEndToEndTests(unittest.TestCase):

    def test_demo_command_outputs(self):
        with tempfile.TemporaryDirectory() as tmp:
            out_dir = os.path.join(tmp, "demo_out")
            exit_code = cli_main(["demo", out_dir])
            self.assertEqual(exit_code, 0)
            mix_path = os.path.join(out_dir, "mix_stereo.wav")
            left, right, rate = read_stereo_wav(mix_path)
            self.assertEqual(rate, SR)
            self.assertEqual(len(left), 4 * SR)
            with open(os.path.join(out_dir, "mix_summary.json"),
                      encoding="utf-8") as handle:
                summary = json.load(handle)
            self.assertEqual(len(summary["sources"]), 4)
            self.assertIn("quantization", summary)
            for source in summary["sources"]:
                self.assertTrue(os.path.exists(source["csv_path"]))
            # 样例单路都留了余量，默认场景不应削顶。
            self.assertFalse(summary["would_clip_pcm"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
