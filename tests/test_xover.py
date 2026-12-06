"""Unit tests for the crossover preview tool.

Run from the repository root with ``python3 -m unittest discover -s tests``.
"""

from __future__ import annotations

import math
import struct
import tempfile
import unittest
from pathlib import Path

from xover.delay import apply_delay, delay_in_samples, fractional_kernel, split_delay
from xover.filters import (
    apply_sections,
    build_crossover,
    crossover_bandwidth_ok,
    default_high_polarity,
    frequency_response,
)
from xover.render import RenderSettings, peak, render, render_preview, scaled_branches
from xover.response import analyze
from xover.signals import make_impulse, make_sweep
from xover.wavio import WavError, quantize, read_wav, write_wav


FS = 48000


class WavIoTests(unittest.TestCase):
    def test_round_trip_16_and_24_bit(self):
        with tempfile.TemporaryDirectory() as tmp:
            values = [-1.0, -0.5, -0.25, 0.0, 0.25, 0.5, 0.999]
            for bits in (16, 24):
                path = Path(tmp) / f"rt{bits}.wav"
                write_wav(path, quantize(values, bits), FS, bits)
                data = read_wav(path)
                self.assertEqual(data.sample_rate, FS)
                self.assertEqual(data.bits_per_sample, bits)
                self.assertEqual(data.frame_count, len(values))
                for got, want in zip(data.samples, quantize(values, bits)):
                    scale = 2 ** (bits - 1)
                    self.assertAlmostEqual(got * scale, want, delta=0.51)

    def test_rejects_stereo_and_bad_depth(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "bad.wav"
            payload = struct.pack("<4h", 0, 0, 0, 0)
            fmt = struct.pack("<HHIIHH", 1, 2, 44100, 44100 * 4, 4, 16)
            chunks = b"fmt " + struct.pack("<I", len(fmt)) + fmt
            chunks += b"data" + struct.pack("<I", len(payload)) + payload
            path.write_bytes(b"RIFF" + struct.pack("<I", 4 + len(chunks)) + b"WAVE" + chunks)
            with self.assertRaises(WavError):
                read_wav(path)

    def test_quantize_clamps(self):
        ints = quantize([2.0, -2.0], 16)
        self.assertEqual(ints, [32767.0, -32768.0])


class FilterTests(unittest.TestCase):
    def test_bandwidth_guard(self):
        ok, reason = crossover_bandwidth_ok(44100, 22050)
        self.assertFalse(ok)
        self.assertIn("Nyquist", reason)
        ok, reason = crossover_bandwidth_ok(44100, 30000)
        self.assertFalse(ok)
        ok, _ = crossover_bandwidth_ok(44100, 2000)
        self.assertTrue(ok)

    def test_default_polarity_sums_flat(self):
        for order in (12, 24):
            c = build_crossover(FS, 1000.0, order)
            table = analyze(c, [1000.0], high_polarity=default_high_polarity(order))
            self.assertLess(abs(table.points[0].sum_db), 0.05)
            table = analyze(c, [1000.0], high_polarity=-default_high_polarity(order))
            self.assertLess(table.points[0].sum_db, -60.0)

    def test_slopes(self):
        c = build_crossover(FS, 1000.0, 12)
        low_4k = 20 * math.log10(abs(frequency_response(c.low_sections, FS, 4000.0)))
        self.assertLess(low_4k, -23.0)
        self.assertGreater(low_4k, -26.0)
        c = build_crossover(FS, 1000.0, 24)
        low_4k = 20 * math.log10(abs(frequency_response(c.low_sections, FS, 4000.0)))
        self.assertLess(low_4k, -47.0)
        self.assertGreater(low_4k, -50.0)

    def test_sum_is_flat_away_from_crossover(self):
        for order in (12, 24):
            c = build_crossover(FS, 1000.0, order)
            for f in (100.0, 300.0, 3000.0, 8000.0, 15000.0):
                low = frequency_response(c.low_sections, FS, f)
                high = frequency_response(c.high_sections, FS, f) * default_high_polarity(order)
                self.assertLess(abs(20 * math.log10(abs(low + high))), 0.05, (order, f))


class DelayTests(unittest.TestCase):
    def test_identity(self):
        rng = [0.1, -0.2, 0.3]
        self.assertEqual(apply_delay(rng, 0.0, FS), rng)

    def test_fractional_positions(self):
        for samples_delay in (0.25, 0.5, 0.75, 1.25, 2.0):
            ms = samples_delay * 1000.0 / FS
            impulse = [0.0] * 256
            impulse[100] = 1.0
            out = apply_delay(impulse, ms, FS)
            centroid = sum(v * i for i, v in enumerate(out)) / sum(out)
            self.assertAlmostEqual(centroid, 100.0 + samples_delay, delta=0.01)

    def test_split_edge(self):
        whole, frac = split_delay(1.0 * 1000.0 / FS, FS)
        self.assertEqual(whole, 1)
        self.assertEqual(frac, 0.0)
        whole, frac = split_delay(0.999 * 1000.0 / FS, FS)
        self.assertEqual(whole, 0)

    def test_dc_gain(self):
        out = apply_delay([1.0] * 512, 0.5 * 1000.0 / FS, FS)
        self.assertAlmostEqual(sum(out[100:400]) / 300.0, 1.0, delta=1e-9)

    def test_negative_rejected(self):
        with self.assertRaises(ValueError):
            apply_delay([0.0], -1.0, FS)


class RenderTests(unittest.TestCase):
    def setUp(self):
        self.impulse, self.index = make_impulse(FS, duration_ms=200.0)

    def test_timeline_length_and_shared_grid(self):
        settings = RenderSettings(FS, 1000.0, 24, tail_ms=50.0, high_delay_ms=1.0)
        result = render(self.impulse, settings)
        expected = len(self.impulse) + round(0.05 * FS) + math.ceil(1.0 * FS / 1000.0)
        self.assertEqual(result.frame_count, expected)
        self.assertEqual(len(result.low.samples), result.frame_count)
        self.assertEqual(len(result.high.samples), result.frame_count)
        for i in range(0, result.frame_count, 997):
            self.assertAlmostEqual(
                result.summed[i], result.low.samples[i] + result.high.samples[i], delta=1e-12
            )

    def test_gain_and_polarity(self):
        base = render(self.impulse, RenderSettings(FS, 1000.0, 24))
        trimmed = render(
            self.impulse,
            RenderSettings(FS, 1000.0, 24, low_gain=0.5, high_gain=0.5),
        )
        for i in range(0, base.frame_count, 101):
            self.assertAlmostEqual(trimmed.low.samples[i], 0.5 * base.low.samples[i], delta=1e-15)
        flipped = render(self.impulse, RenderSettings(FS, 1000.0, 24, high_polarity=-1))
        for i in range(0, base.frame_count, 101):
            self.assertAlmostEqual(flipped.high.samples[i], -base.high.samples[i], delta=1e-15)

    def test_preview_mid_file_matches_full_slice(self):
        settings = RenderSettings(FS, 1000.0, 24, high_delay_ms=0.5 * 1000.0 / FS)
        result = render(self.impulse, settings)
        preview = render_preview(result, 0.05, 0.04)
        for preview_branch, full_branch in (
            (preview.low, result.low.samples),
            (preview.high, result.high.samples),
            (preview.summed, result.summed),
        ):
            want = full_branch[preview.start_frame:preview.end_frame]
            self.assertEqual(preview_branch, want)

    def test_group_attenuation_preserves_relative_level(self):
        result = render(self.impulse, RenderSettings(FS, 1000.0, 24, low_gain=0.5))
        scaled = scaled_branches(result, 0.25)
        low_peak = peak(scaled.low.samples)[0]
        high_peak = peak(scaled.high.samples)[0]
        self.assertAlmostEqual(low_peak / high_peak, peak(result.low.samples)[0] / peak(result.high.samples)[0], places=12)
        self.assertLess(low_peak, peak(result.low.samples)[0])

    def test_bad_settings_rejected(self):
        with self.assertRaises(ValueError):
            RenderSettings(FS, 30000.0, 24)
        with self.assertRaises(ValueError):
            RenderSettings(FS, 1000.0, 24, high_delay_ms=-1.0)
        with self.assertRaises(ValueError):
            RenderSettings(FS, 1000.0, 36)


class ResponseTests(unittest.TestCase):
    def test_gain_trim_vs_cancellation_are_distinguishable(self):
        c = build_crossover(FS, 1000.0, 24)
        trimmed = analyze(c, [1000.0], low_gain=0.5, high_gain=0.5, high_polarity=1)
        p = trimmed.points[0]
        self.assertAlmostEqual(p.sum_db, -6.02, delta=0.05)
        self.assertGreater(p.sum_db, p.low_db - 1.0)
        cancelled = analyze(c, [1000.0], high_polarity=-1)
        p = cancelled.points[0]
        self.assertLess(p.sum_db, -100.0)

    def test_half_sample_delay_shifts_phase_and_keeps_sum_sane(self):
        c = build_crossover(FS, 1000.0, 24)
        half_ms = 0.5 * 1000.0 / FS
        base = analyze(c, [1000.0], high_polarity=1)
        delayed = analyze(c, [1000.0], high_polarity=1, high_delay_ms=half_ms)
        self.assertAlmostEqual(base.points[0].sum_db, 0.0, delta=0.05)
        self.assertGreater(delayed.points[0].high_phase_deg, 170.0)
        self.assertLess(delayed.points[0].high_phase_deg, 180.0)
        self.assertAlmostEqual(delayed.points[0].sum_db, -0.0, delta=0.1)


class SignalTests(unittest.TestCase):
    def test_impulse_shape(self):
        samples, index = make_impulse(FS, duration_ms=100.0, amplitude=0.9)
        self.assertEqual(len(samples), 4800)
        self.assertAlmostEqual(samples[index], 0.9)
        self.assertEqual(sum(1 for v in samples if v != 0.0), 1)

    def test_sweep_range(self):
        samples = make_sweep(FS, duration_ms=200.0)
        self.assertLessEqual(max(abs(v) for v in samples), 0.5)
        with self.assertRaises(ValueError):
            make_sweep(FS, end_hz=30000.0)


if __name__ == "__main__":
    unittest.main()
