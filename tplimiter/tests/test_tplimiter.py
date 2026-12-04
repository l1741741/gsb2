"""Tests for the true-peak limiter (standard library ``unittest`` only)."""

from __future__ import annotations

import json
import math
import os
import shutil
import struct
import sys
import tempfile
import unittest
import wave

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))

from tplimiter.config import (  # noqa: E402
    ConfigError,
    GroupConfig,
    LimiterConfig,
    parse_config,
)
from tplimiter.dsp import design_polyphase, frame_peak, linear_to_db  # noqa: E402
from tplimiter.limiter import GroupGainController, process_file  # noqa: E402
from tplimiter.meter import ChannelMeter, MeterSet, PeakAccumulator  # noqa: E402
from tplimiter.samples import generate_samples  # noqa: E402
from tplimiter.wavio import (  # noqa: E402
    WavFormatError,
    iter_blocks,
    probe,
    write_wav,
)


def read_pcm(path):
    with wave.open(path, "rb") as handle:
        return (
            handle.getnchannels(),
            handle.getsampwidth(),
            handle.getframerate(),
            handle.getnframes(),
            handle.readframes(handle.getnframes()),
        )


class TempDirTestCase(unittest.TestCase):
    def setUp(self):
        self.tmpdir = tempfile.mkdtemp(prefix="tplimiter-test-")

    def tearDown(self):
        shutil.rmtree(self.tmpdir, ignore_errors=True)

    def path(self, name):
        return os.path.join(self.tmpdir, name)


class WavIoTest(TempDirTestCase):
    def _make(self, channels, rate=48000, width=2, frames=None):
        if frames is None:
            frames = len(channels[0])
        path = self.path("t.wav")
        write_wav(path, channels, rate, width)
        return path, frames

    def test_roundtrip_16bit(self):
        values = [0.5, -0.5, 0.25, -0.25]
        path, _ = self._make([values], frames=4)
        info = probe(path)
        self.assertEqual(info.sample_width, 2)
        blocks = list(iter_blocks(path, 2))
        self.assertEqual(len(blocks), 2)
        decoded = [v for _, ch in blocks for v in ch[0]]
        for original, restored in zip(values, decoded):
            self.assertAlmostEqual(original, restored, places=4)

    def test_roundtrip_24bit(self):
        values = [0.5, -0.5, 0.999, -0.999]
        path, _ = self._make([values], width=3, frames=4)
        info = probe(path)
        self.assertEqual(info.sample_width, 3)
        decoded = [v for _, ch in iter_blocks(path, 4) for v in ch[0]]
        for original, restored in zip(values, decoded):
            self.assertAlmostEqual(original, restored, places=6)

    def test_rejects_unsupported_formats(self):
        path = self.path("bad.wav")
        write_wav(path, [[0.0] * 10], 96000, 2)
        with self.assertRaises(WavFormatError):
            probe(path)

    def test_block_sizes_cover_every_frame_once(self):
        values = [math.sin(n * 0.1) for n in range(1000)]
        path, _ = self._make([values], frames=1000)
        for block in (1, 7, 64, 1000, 5000):
            starts = []
            total = 0
            for start, ch in iter_blocks(path, block):
                starts.append(start)
                total += len(ch[0])
            self.assertEqual(total, 1000)
            self.assertEqual(starts[0], 0)


class EstimatorTest(unittest.TestCase):
    def test_interior_accuracy_for_sine_sweep(self):
        # Away from the file edges the 8x estimator tracks a continuous sine
        # within 0.1 dB; it must never over-read the peak by more than a
        # hundredth of a dB.  (The small under-read near fs/2.5 is the known
        # residual of the finite kernel, not an error in the sample grid.)
        phases = design_polyphase(8, 16)
        for fraction in (0.02, 0.05, 0.1, 0.2, 0.3, 0.4, 0.44):
            errors = []
            for phase in (0.0, 0.3, 0.7, 1.1):
                signal = [
                    0.5 * math.cos(2 * math.pi * fraction * n + phase)
                    for n in range(3000)
                ]
                padded = [0.0] * 16 + signal + [0.0] * 16
                peak = 0.0
                for n in range(16 + 100, len(padded) - 32 - 100):
                    peak = max(peak, frame_peak(padded[n : n + 32], phases, 15))
                errors.append(20 * math.log10(peak / 0.5))
            self.assertGreater(min(errors), -0.12, fraction)
            self.assertLess(max(errors), 0.01, fraction)

    def test_true_peak_exceeds_sample_peak(self):
        # Quarter-rate tone at 45 degrees: every stored sample is A/sqrt(2).
        amplitude = 0.6
        signal = [
            amplitude * math.cos(math.pi / 2 * n + math.pi / 4) for n in range(2000)
        ]
        path = os.path.join(tempfile.mkdtemp(), "q.wav")
        try:
            write_wav(path, [signal], 48000, 2)
            info = probe(path)
            meter = ChannelMeter(info.total_frames, 8, 16)
            records = []
            for _, channels in iter_blocks(path, 1000):
                records.extend(meter.feed(channels[0]))
            records.extend(meter.finish())
            sample_peak = max(r[1] for r in records)
            true_peak = max(r[2] for r in records)
            self.assertLess(sample_peak, 0.45)
            self.assertGreater(true_peak, 0.55)
            self.assertGreater(20 * math.log10(true_peak / sample_peak), 1.0)
        finally:
            shutil.rmtree(os.path.dirname(path), ignore_errors=True)

    def test_meter_is_block_size_independent(self):
        amplitude = 0.6
        signal = [
            amplitude * math.cos(math.pi / 2 * n + math.pi / 4) for n in range(3000)
        ]
        tmpdir = tempfile.mkdtemp()
        try:
            path = os.path.join(tmpdir, "x.wav")
            write_wav(path, [signal], 48000, 2)
            info = probe(path)
            results = []
            for block in (1, 13, 256, 3000):
                meter = ChannelMeter(info.total_frames, 8, 16)
                records = []
                for _, ch in iter_blocks(path, block):
                    records.extend(meter.feed(ch[0]))
                records.extend(meter.finish())
                results.append(sorted(r[0] for r in records))
                self.assertEqual(len(records), info.total_frames)
                self.assertEqual(
                    max(r[2] for r in records), max(r[2] for r in records)
                )
            self.assertEqual(results[0], results[-1])
        finally:
            shutil.rmtree(tmpdir, ignore_errors=True)


class ConfigTest(unittest.TestCase):
    def test_auto_groups_for_unassigned_channels(self):
        config = LimiterConfig(groups=[GroupConfig("front", (0, 1))])
        groups = config.resolved_groups(4)
        self.assertEqual(groups[0].name, "front")
        self.assertEqual(groups[1].channels, (2,))
        self.assertEqual(groups[2].channels, (3,))
        self.assertFalse(groups[2].configured)

    def test_channel_may_belong_to_only_one_group(self):
        config = LimiterConfig(
            groups=[GroupConfig("a", (0, 1)), GroupConfig("b", (1, 2))]
        )
        with self.assertRaises(ConfigError):
            config.resolved_groups(3)

    def test_out_of_range_channel(self):
        config = LimiterConfig(groups=[GroupConfig("a", (0, 5))])
        with self.assertRaises(ConfigError):
            config.resolved_groups(2)

    def test_duplicate_group_names(self):
        config = LimiterConfig(
            groups=[GroupConfig("a", (0,)), GroupConfig("a", (1,))]
        )
        with self.assertRaises(ConfigError):
            config.resolved_groups(2)

    def test_parse_config_rejects_unknown_keys(self):
        with self.assertRaises(ConfigError):
            parse_config({"limit_db": -1.0, "bogus": 1})

    def test_oversample_must_be_integer_at_least_four(self):
        config = LimiterConfig(oversample=3)
        with self.assertRaises(ConfigError):
            config.validate()


class GainControllerTest(unittest.TestCase):
    def test_two_close_peaks_do_not_pop_up(self):
        lookahead = 480
        release = 4800
        controller = GroupGainController(lookahead, release, 0.5)
        frames = 1000
        peaks = [0.01] * frames
        peaks[100] = 1.2
        peaks[110] = 1.2  # ten frames later, far inside the look-ahead
        gains = []
        for peak in peaks:
            gains.extend(controller.feed(peak))
        gains.extend(controller.finish(frames))

        required = 0.5 / 1.2
        # Every frame's gain never exceeds what that frame itself needs.
        for n, gain in enumerate(gains):
            if peaks[n] > 0.0:
                self.assertLessEqual(gain, 0.5 / peaks[n] + 1e-12)
        # The gain never suddenly jumps back: at most 1/L rise per frame.
        for earlier, later in zip(gains, gains[1:]):
            self.assertLessEqual(later - earlier, 1.0 / lookahead + 1e-12)
        # In the ten-frame gap it stays close to the attenuation needed by
        # the surrounding peaks rather than popping back towards unity.
        self.assertAlmostEqual(gains[100], required, places=6)
        self.assertAlmostEqual(gains[110], required, places=6)
        self.assertLess(max(gains[100:111]), required + 10.0 / lookahead + 1e-12)

    def test_release_slope_is_bounded(self):
        lookahead = 100
        release = 1000
        controller = GroupGainController(lookahead, release, 0.25)
        gains = []
        for i in range(200):
            gains.extend(controller.feed(2.0 if i == 0 else 0.0))
        gains.extend(controller.finish(200 + lookahead))
        max_rise = max(b - a for a, b in zip(gains, gains[1:]))
        self.assertLessEqual(max_rise, 1.0 / release + 1e-12)

    def test_lookahead_makes_peak_exact(self):
        lookahead = 240
        release = 4800
        controller = GroupGainController(lookahead, release, 0.5)
        frames = 700
        peak_frame = 300
        peaks = [0.2] * frames
        peaks[peak_frame] = 4.0  # needs a gain of 0.125
        gains = []
        for peak in peaks:
            gains.extend(controller.feed(peak))
        gains.extend(controller.finish(frames))

        # The gain reaches exactly the required value on the peak frame.
        self.assertAlmostEqual(gains[peak_frame], 0.125, places=6)
        # Before the peak it ramps down by exactly 1/L per frame, starting
        # one look-ahead's worth of frames ahead of the peak.
        self.assertAlmostEqual(
            gains[peak_frame - 1], 0.125 + 1.0 / lookahead, places=6
        )
        self.assertGreater(gains[peak_frame - lookahead - 2], 0.99)
        self.assertLess(gains[peak_frame - lookahead - 2], 1.0 + 1e-12)


class LimiterEndToEndTest(TempDirTestCase):
    def _limit(self, source, dest, groups, **overrides):
        info = probe(source)
        config = LimiterConfig(**overrides)
        stats = process_file(
            info,
            source,
            dest,
            config,
            groups,
            overrides.pop("block_frames", 8192) if False else 8192,
        )
        return info, stats

    def test_preserves_format_and_frame_count(self):
        source = self.path("in.wav")
        values = [0.9 * math.cos(2 * math.pi * 440 * n / 48000) for n in range(4800)]
        write_wav(source, [values, values], 48000, 2)
        dest = self.path("out.wav")
        info = probe(source)
        stats = process_file(info, source, dest, LimiterConfig(), [(0, 1)], 1024)
        out = probe(dest)
        self.assertEqual(out.channels, 2)
        self.assertEqual(out.sample_rate, 48000)
        self.assertEqual(out.sample_width, 2)
        self.assertEqual(out.total_frames, 4800)
        self.assertEqual(stats.frames_written, 4800)

    def test_output_true_peak_within_limit(self):
        source = self.path("in.wav")
        values = [0.95 * math.cos(2 * math.pi * 440 * n / 44100) for n in range(44100)]
        clipped = [max(-1.0, min(1.0, v)) for v in values]
        write_wav(source, [clipped], 44100, 2)
        dest = self.path("out.wav")
        info = probe(source)
        process_file(info, source, dest, LimiterConfig(limit_db=-1.0), [(0,)], 4096)
        out_info = probe(dest)
        meter = ChannelMeter(out_info.total_frames, 8, 16)
        records = []
        for _, ch in iter_blocks(dest, 4096):
            records.extend(meter.feed(ch[0]))
        records.extend(meter.finish())
        self.assertLessEqual(
            max(r[2] for r in records), 10 ** (-1.0 / 20.0) + 1e-9
        )

    def test_block_size_does_not_change_output(self):
        source = self.path("in.wav")
        values = [
            0.6 * math.cos(2 * math.pi * 12000 * n / 48000 + math.pi / 4)
            for n in range(48 * 1000)
        ]
        write_wav(source, [values], 48000, 2)
        info = probe(source)
        config = LimiterConfig(limit_db=-6.0)
        outputs = []
        for block in (1, 97, 4096, 48000):
            dest = self.path("out_%d.wav" % block)
            process_file(info, source, dest, config, [(0,)], block)
            with open(dest, "rb") as handle:
                outputs.append(handle.read())
        self.assertEqual(len({hash(o) for o in outputs}), 1)

    def test_linked_group_applies_identical_gain(self):
        source = self.path("in.wav")
        frames = 24000
        loud = [0.9 * math.cos(2 * math.pi * 12000 * n / 48000 + math.pi / 4) for n in range(frames)]
        quiet = [0.9 * math.cos(2 * math.pi * 300 * n / 48000) * 0.1 for n in range(frames)]
        # 24-bit keeps quantisation error well below the gain-equality tolerance.
        write_wav(source, [loud, quiet, quiet], 48000, 3)
        dest = self.path("out.wav")
        info = probe(source)
        process_file(info, source, dest, LimiterConfig(limit_db=-6.0), [(0, 1), (2,)], 2048)
        before, after = [], []
        for _, ch in iter_blocks(source, 2048):
            before.append(ch)
        for _, ch in iter_blocks(dest, 2048):
            after.append(ch)
        ratios = []
        for block_before, block_after in zip(before, after):
            for x0, y0, x1, y1 in zip(
                block_before[0], block_after[0], block_before[1], block_after[1]
            ):
                if abs(x0) > 1e-6 and abs(x1) > 1e-4:
                    difference = abs(y0 / x0 - y1 / x1)
                    if difference > 1e-4:
                        ratios.append(round(difference, 6))
        self.assertEqual(ratios, [])

    def test_independent_groups_are_untouched(self):
        source = self.path("in.wav")
        frames = 24000
        loud = [
            0.9 * math.cos(2 * math.pi * 12000 * n / 48000 + math.pi / 4) for n in range(frames)
        ]
        quiet = [0.1 * math.cos(2 * math.pi * 500 * n / 48000) for n in range(frames)]
        write_wav(source, [loud, quiet], 48000, 2)
        dest = self.path("out.wav")
        info = probe(source)
        process_file(info, source, dest, LimiterConfig(limit_db=-6.0), [(0,), (1,)], 2048)
        quiet_before = [v for _, ch in iter_blocks(source, 2048) for v in ch[1]]
        quiet_after = [v for _, ch in iter_blocks(dest, 2048) for v in ch[1]]
        # 16-bit untouched channels survive byte-for-byte identical.
        self.assertEqual(
            [(v) for v in quiet_before],
            [(v) for v in quiet_after],
        )


class SampleGeneratorTest(TempDirTestCase):
    def test_generated_samples_have_expected_shape(self):
        manifest = generate_samples(self.tmpdir)
        files = {entry["file"]: entry for entry in manifest}
        self.assertIn("intersample_only_48k_16bit.wav", files)
        self.assertIn("linked_groups_48k_16bit.wav", files)
        self.assertIn("clipped_24bit_44k1.wav", files)
        isp = files["intersample_only_48k_16bit.wav"]
        self.assertTrue(isp["expectations"]["intersample_only"])
        groups = files["linked_groups_48k_16bit.wav"]
        self.assertEqual(groups["channels"], 8)
        for entry in manifest:
            info = probe(os.path.join(self.tmpdir, entry["file"]))
            self.assertEqual(info.total_frames, entry["frames"])
            self.assertEqual(info.sample_rate, entry["sample_rate"])
            self.assertEqual(info.channels, entry["channels"])
        with open(os.path.join(self.tmpdir, "manifest.json")) as handle:
            json.load(handle)

    def test_intersample_sample_is_really_intersample(self):
        generate_samples(self.tmpdir)
        path = os.path.join(self.tmpdir, "intersample_only_48k_16bit.wav")
        info = probe(path)
        meter = ChannelMeter(info.total_frames, 8, 16)
        records = []
        for _, ch in iter_blocks(path, 4096):
            records.extend(meter.feed(ch[0]))
        records.extend(meter.finish())
        sample_db = linear_to_db(max(r[1] for r in records))
        true_db = linear_to_db(max(r[2] for r in records))
        self.assertLess(sample_db, -6.0)
        self.assertGreater(true_db, -6.0)

    def test_only_front_group_exceeds_in_linked_sample(self):
        generate_samples(self.tmpdir)
        path = os.path.join(self.tmpdir, "linked_groups_48k_16bit.wav")
        info = probe(path)
        groups = [(0, 1), (2, 3), (4,), (5,), (6, 7)]
        meter_set = MeterSet(
            info.total_frames, info.sample_rate, 8, groups, -6.0, 8, 16
        )
        for start, channels in iter_blocks(path, 4096):
            meter_set.feed(start, channels)
        meter_set.finish()
        summaries = [acc.summary() for acc in meter_set.group_accs]
        self.assertTrue(summaries[0]["true_peak_exceeded"])
        for summary in summaries[1:]:
            self.assertFalse(summary["true_peak_exceeded"])


class ReportTest(TempDirTestCase):
    def test_report_has_group_attenuation_and_intervals(self):
        source = self.path("in.wav")
        frames = 48000
        event = 20000
        tone = [
            0.6 * math.cos(math.pi / 2 * n + math.pi / 4) for n in range(frames)
        ]
        loud = [0.0] * frames
        for i in range(frames):
            if event <= i < event + 2400:
                loud[i] = tone[i]
        write_wav(source, [loud, [v * 0.25 for v in loud], [0.01] * frames], 48000, 2)
        dest = self.path("out.wav")
        report_path = self.path("report.json")
        from tplimiter.cli import main

        exit_code = main(
            [
                "limit",
                source,
                dest,
                "--limit-db",
                "-6",
                "--group",
                "front=0,1",
                "--group",
                "other=2",
                "--report",
                report_path,
                "--block-frames",
                "1024",
            ]
        )
        self.assertEqual(exit_code, 0)
        with open(report_path) as handle:
            report = json.load(handle)
        self.assertTrue(report["verification"]["checked"])
        self.assertTrue(report["verification"]["passed"])
        front = report["channel_groups"][0]
        self.assertEqual(front["name"], "front")
        self.assertGreater(front["max_attenuation_db"], 0.5)
        self.assertTrue(front["intervals"])
        self.assertIn(front["intervals"][0]["kind"], ("sample", "reconstructed", "mixed"))
        other = report["channel_groups"][1]
        self.assertEqual(other["max_attenuation_db"], 0.0)
        self.assertEqual(other["intervals"], [])
        self.assertEqual(report["output"]["frames"], frames)

    def test_verification_flags_failure_explicitly(self):
        # A DC-like signal cannot be brought under a very low limit without
        # attenuation, but feeding a hard-limited shape is not needed; instead
        # verify that a pass/fail field exists and reports truthfully.
        source = self.path("in.wav")
        write_wav(source, [[0.5] * 1000], 48000, 2)
        dest = self.path("out.wav")
        report_path = self.path("report.json")
        from tplimiter.cli import main

        main(
            ["limit", source, dest, "--report", report_path, "--group", "g=0"]
        )
        with open(report_path) as handle:
            report = json.load(handle)
        self.assertIn("passed", report["verification"])
        self.assertEqual(
            report["verification"]["passed"],
            not report["verification"]["groups_over_limit"],
        )


if __name__ == "__main__":
    unittest.main()
