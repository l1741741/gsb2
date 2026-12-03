"""Unit tests for the offline sampler. Stdlib unittest only.

Run from the sampler directory::

    python3 -I run_tests.py
"""

import json
import math
import os
import sys
import tempfile
import unittest
import wave

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "src"))

from sampler.engine import RenderEngine  # noqa: E402
from sampler.manifest import ConfigError, NoteEvent, load_events, load_manifest  # noqa: E402
from sampler.resolution import resolve  # noqa: E402
from sampler.wavio import read_wav, write_wav  # noqa: E402

SR = 16000


def sine_sample(freq=440.0, seconds=0.1, level=0.8, sr=SR, channels=1):
    n = int(seconds * sr)
    base = [
        level * math.sin(2.0 * math.pi * freq * i / sr) for i in range(n)
    ]
    if channels == 1:
        return [base]
    return [base, [x * 0.5 for x in base]]


def noise_sample(seconds=0.05, level=0.5, sr=SR, channels=1):
    # Deterministic pseudo-noise without relying on random module state.
    n = int(seconds * sr)
    vals = [
        level * (((i * 1103515245 + 12345) & 0x7FFF) / 16384.0 - 1.0)
        for i in range(n)
    ]
    if channels == 1:
        return [vals]
    return [vals, [-x for x in vals]]


class WavIOTests(unittest.TestCase):
    def test_roundtrip_16bit(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "a.wav")
            data = sine_sample(seconds=0.05)
            write_wav(path, SR, data)
            back = read_wav(path)
            self.assertEqual(back["sample_rate"], SR)
            self.assertEqual(back["channels"], 1)
            self.assertEqual(len(back["data"][0]), len(data[0]))
            # 16-bit quantization stays within ~1 LSB.
            self.assertAlmostEqual(back["data"][0][100], data[0][100], delta=1 / 32000)

    def test_read_24bit_pcm(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "b24.wav")
            frames = b"".join(
                int(0.25 * (1 << 23)).to_bytes(3, "little", signed=True)
                for _ in range(8)
            )
            with wave.open(path, "wb") as wf:
                wf.setnchannels(1)
                wf.setsampwidth(3)
                wf.setframerate(SR)
                wf.writeframes(frames)
            back = read_wav(path)
            self.assertAlmostEqual(back["data"][0][0], 0.25, delta=1e-7)

    def test_stereo_roundtrip(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "st.wav")
            write_wav(path, SR, sine_sample(channels=2))
            back = read_wav(path)
            self.assertEqual(back["channels"], 2)


class BankBuilder:
    """Builds a temp sample bank and manifest for engine tests."""

    def __init__(self, tmp, pitches=(60, 62), release=True, stereo_release=True,
                 press_seconds=0.3, hard_level=0.9, soft_level=0.4):
        self.tmp = tmp
        self.samples = []
        os.makedirs(os.path.join(tmp, "samples"), exist_ok=True)
        for pitch in pitches:
            self._add(
                f"samples/p{pitch}_soft.wav", "press", pitch, 1, 64,
                sine_sample(seconds=press_seconds, level=soft_level),
            )
            self._add(
                f"samples/p{pitch}_hard.wav", "press", pitch, 65, 127,
                sine_sample(seconds=press_seconds, level=hard_level),
            )
        if release:
            self._add(
                "samples/r60.wav", "release", 60, 1, 127,
                noise_sample(channels=2 if stereo_release else 1),
            )

    def _add(self, rel, purpose, pitch, vmin, vmax, data):
        write_wav(os.path.join(self.tmp, rel), SR, data)
        self.samples.append(
            {"path": rel, "purpose": purpose, "pitch": pitch,
             "vel_min": vmin, "vel_max": vmax}
        )

    def manifest(self, **overrides):
        payload = {
            "sample_rate": SR,
            "max_pitch_shift_semitones": 1,
            "release_fade_ms": 5,
            "end_fade_ms": 5,
            "peak_limit": 0.99,
            "on_peak_overflow": "clip",
            "samples": self.samples,
        }
        payload.update(overrides)
        path = os.path.join(self.tmp, "manifest.json")
        with open(path, "w", encoding="utf-8") as fh:
            json.dump(payload, fh)
        return load_manifest(path)


def ev(time, kind, eid, pitch, velocity=None):
    return NoteEvent(time, kind, eid, pitch, velocity, line=0)


class ResolutionTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.bank = BankBuilder(self.tmp.name)
        self.manifest = self.bank.manifest()

    def tearDown(self):
        self.tmp.cleanup()

    def test_velocity_boundary_64_and_65(self):
        r64 = resolve(self.manifest, "press", 60, 64)
        r65 = resolve(self.manifest, "press", 60, 65)
        self.assertEqual(r64.velocity_match, "exact")
        self.assertEqual(r65.velocity_match, "exact")
        self.assertEqual(r64.layer.vel_max, 64)
        self.assertEqual(r65.layer.vel_min, 65)
        self.assertIn("highest vel_min", r64.note)

    def test_overlapping_layers_choose_highest_vel_min(self):
        # Add an overlapping layer 70..90 alongside hard 65..127. Velocity 80
        # is covered by both; the layer with the highest vel_min wins.
        from sampler.manifest import SampleLayer
        narrow_path = "samples/p60_narrow.wav"
        write_wav(os.path.join(self.tmp.name, narrow_path), SR, sine_sample())
        self.manifest.layers.append(
            SampleLayer(narrow_path, "press", 60, 70, 90, index=99)
        )
        r = resolve(self.manifest, "press", 60, 80)
        self.assertEqual(r.layer.vel_min, 70)
        self.assertEqual(r.velocity_match, "exact")

    def test_out_of_range_velocity_uses_nearest_layer(self):
        from sampler.manifest import SampleLayer
        layers = [
            layer for layer in self.manifest.layers
            if not (layer.pitch == 60 and layer.purpose == "press" and layer.vel_min == 65)
        ]
        layers.append(SampleLayer("x", "press", 60, 65, 100, index=5))
        self.manifest.layers = layers
        r2 = resolve(self.manifest, "press", 60, 127)
        self.assertEqual(r2.velocity_match, "out_of_range_fallback")
        self.assertEqual(r2.velocity_distance, 27)

    def test_pitch_substitution_and_limit(self):
        ok = resolve(self.manifest, "press", 61, 70)
        self.assertEqual(ok.recorded_pitch, 60)
        self.assertAlmostEqual(ok.pitch_shift_semitones, 1.0)
        self.assertAlmostEqual(ok.playback_ratio, 2 ** (1 / 12))
        bad = resolve(self.manifest, "press", 64, 70)
        self.assertEqual(bad.pitch_status, "pitch_shift_exceeded")
        self.assertIsNone(bad.playback_ratio)

    def test_nearest_pitch_tie_prefers_lower(self):
        # Recorded pitches 60 and 62: target 61 is equidistant -> lower (60).
        r = resolve(self.manifest, "press", 61, 50)
        self.assertEqual(r.recorded_pitch, 60)

    def test_no_layer_for_purpose(self):
        bank = BankBuilder(self.tmp.name + "_norel", release=False)
        manifest = bank.manifest()
        r = resolve(manifest, "release", 60, 80)
        self.assertEqual(r.pitch_status, "no_layer")


class EngineTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = self._tmp.name
        self.bank = BankBuilder(self.tmp)

    def tearDown(self):
        self._tmp.cleanup()

    def _render(self, events, **manifest_overrides):
        manifest = self.bank.manifest(**manifest_overrides)
        engine = RenderEngine(manifest, events, block_size=64)
        return engine.render(), engine

    def test_silence_before_first_event_and_sound_after(self):
        events = [ev(100, "note_on", "a", 60, 80), ev(400, "note_off", "a", 60)]
        result, _ = self._render(events)
        mix = result["mix"][0]
        self.assertTrue(all(v == 0.0 for v in mix[:100]))
        self.assertTrue(any(abs(v) > 0.01 for v in mix[100:200]))

    def test_block_size_invariance(self):
        events = [
            ev(10, "note_on", "a", 60, 80),
            ev(37, "note_on", "b", 60, 40),
            ev(90, "note_off", "a", 60),
            ev(200, "note_off", "b", 60),
        ]
        manifest = self.bank.manifest()
        r1 = RenderEngine(manifest, events, block_size=16).render()
        r2 = RenderEngine(manifest, events, block_size=128).render()
        self.assertEqual(len(r1["mix"][0]), len(r2["mix"][0]))
        for x, y in zip(r1["mix"][0], r2["mix"][0]):
            # Both runs accumulate identical per-frame operations in the same
            # order; only block boundaries differ, so values match closely.
            self.assertAlmostEqual(x, y, delta=1e-9)

    def test_overlapping_same_pitch_noteoff_ends_only_one_voice(self):
        # Different velocity layers -> different gains, so removing one voice
        # changes the RMS energy regardless of sine phase alignment.
        events = [
            ev(0, "note_on", "A", 60, 90),   # hard layer, level 0.9
            ev(100, "note_on", "B", 60, 40),  # soft layer, level 0.4
            ev(300, "note_off", "A", 60),
            ev(2000, "note_off", "B", 60),
        ]
        result, engine = self._render(events)
        mix = result["mix"][0]

        def rms(lo, hi):
            window = mix[lo:hi]
            return math.sqrt(sum(x * x for x in window) / len(window))

        # Both voices sound together first.
        both = rms(150, 250)
        # After A's note-off (frame 300) plus the 5 ms release fade (80 frames
        # at 16 kHz), only the quieter B remains.
        after = rms(420, 800)
        self.assertGreater(both, after * 1.3)
        self.assertGreater(after, 0.1)
        # B survives A's note-off; retired voices are archived separately.
        survivors = {v.event_id for v in engine.voices}
        archived = {v.event_id for v in engine.finished_voices}
        self.assertIn("B", survivors | archived)
        b_voice = next(
            v for v in engine.finished_voices + engine.voices if v.event_id == "B"
        )
        self.assertEqual(b_voice.state, "released")
        # And A was the one released at frame 300, B only at frame 2000.
        a_voice = next(
            v for v in engine.finished_voices + engine.voices if v.event_id == "A"
        )
        self.assertEqual(a_voice.release_frame, 300)
        self.assertEqual(b_voice.release_frame, 2000)

    def test_release_sample_triggers_once_and_carries_tail(self):
        events = [
            ev(0, "note_on", "A", 60, 90),
            ev(200, "note_off", "A", 60),
        ]
        result, engine = self._render(events)
        report = result["report"]
        voice_record = next(v for v in report["voices"] if v["event_id"] == "A")
        self.assertIsNotNone(voice_record["release"])
        self.assertEqual(voice_record["release"]["purpose"], "release")
        # Release is stereo noise: output must have become stereo.
        self.assertEqual(result["channels"], 2)
        # Exactly one release resolution was produced for this id.
        releases = [
            e for e in report["events"]
            if e["type"] == "note_off" and e["release_resolution"]
        ]
        self.assertEqual(len(releases), 1)

    def test_duplicate_note_off_does_not_retrigger_release(self):
        events = [
            ev(0, "note_on", "A", 60, 90),
            ev(100, "note_off", "A", 60),
            ev(120, "note_off", "A", 60),
        ]
        result, _ = self._render(events)
        offs = [e for e in result["report"]["events"] if e["type"] == "note_off"]
        self.assertEqual(offs[0]["status"], "rendered")
        self.assertEqual(offs[1]["status"], "ignored")
        self.assertIn("duplicate_note_off", offs[1]["warnings"])

    def test_unknown_note_off_is_ignored(self):
        events = [ev(50, "note_off", "ghost", 60)]
        result, _ = self._render(events)
        item = result["report"]["events"][0]
        self.assertEqual(item["status"], "ignored")
        self.assertIn("note_off_without_note_on", item["warnings"])

    def test_duplicate_note_on_id_is_ignored(self):
        events = [
            ev(0, "note_on", "A", 60, 90),
            ev(50, "note_on", "A", 60, 90),
            ev(100, "note_off", "A", 60),
        ]
        result, engine = self._render(events)
        ons = [e for e in result["report"]["events"] if e["type"] == "note_on"]
        self.assertEqual(ons[1]["status"], "ignored")
        self.assertEqual(len(engine.event_reports), 3)

    def test_voice_steal_evicts_oldest_and_kills_orphan_release(self):
        events = [
            ev(0, "note_on", "h1", 60, 80),
            ev(10, "note_on", "h2", 60, 80),
            ev(20, "note_on", "h3", 60, 80),
            ev(30, "note_on", "h4", 60, 80),
            ev(200, "note_off", "h1", 60),
            ev(300, "note_off", "h2", 60),
            ev(400, "note_off", "h3", 60),
            ev(500, "note_off", "h4", 60),
        ]
        result, engine = self._render(events, max_voices=2)
        self.assertEqual(len(result["report"]["voice_steals"]), 2)
        self.assertEqual(result["report"]["voice_steals"][0]["event_id"], "h1")
        h1_off = next(
            e for e in result["report"]["events"]
            if e["type"] == "note_off" and e["id"] == "h1"
        )
        self.assertEqual(h1_off["status"], "ignored")
        self.assertIn("note_off_for_stolen_voice", h1_off["warnings"])
        self.assertIsNone(h1_off["release_resolution"])
        # Never more than max_voices slot holders at any time.
        self.assertLessEqual(engine.max_observed_voices, 2)

    def test_rejected_pitch_does_not_render(self):
        events = [
            ev(0, "note_on", "far", 64, 80),
            ev(100, "note_off", "far", 64),
        ]
        result, _ = self._render(events)
        on = result["report"]["events"][0]
        self.assertEqual(on["status"], "rejected")
        self.assertIn("pitch_shift_exceeded", on["warnings"])
        self.assertTrue(all(abs(v) < 1e-12 for ch in result["mix"] for v in ch))

    def test_pitch_shift_changes_playback_length(self):
        # No release samples here: otherwise the late note-off would dominate
        # the output length and hide the resampled body-length difference.
        bank = BankBuilder(self.tmp + "_norel", release=False)
        manifest = bank.manifest()
        base = [
            ev(0, "note_on", "a", 60, 80),
        ]
        shifted = [
            ev(0, "note_on", "a", 61, 80),
        ]
        r0 = RenderEngine(manifest, base).render()
        r1 = RenderEngine(manifest, shifted).render()
        # Ratio > 1 means the shifted body consumes fewer output frames.
        self.assertLess(len(r1["mix"][0]), len(r0["mix"][0]))


    def test_late_note_off_after_natural_end_still_plays_release(self):
        # The press body (0.3 s) ends long before the note-off. The release
        # sample must still render once, identically for any block size.
        events = [
            ev(0, "note_on", "late", 60, 80),
            ev(int(0.9 * SR), "note_off", "late", 60),
        ]
        r_small = RenderEngine(self.bank.manifest(), events, block_size=1).render()
        r_big = RenderEngine(self.bank.manifest(), events, block_size=4096).render()
        for c1, c2 in zip(r_small["mix"], r_big["mix"]):
            self.assertEqual(len(c1), len(c2))
            self.assertTrue(all(x == y for x, y in zip(c1, c2)))
        voice = next(
            v for v in r_small["report"]["voices"] if v["event_id"] == "late"
        )
        self.assertEqual(voice["voice_state"], "released")
        self.assertIsNotNone(voice["release"])
        # The output extends into the release tail past the note-off frame.
        self.assertGreater(r_small["frames"], int(0.9 * SR))


class PeakTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = self._tmp.name

    def tearDown(self):
        self._tmp.cleanup()

    def _events(self):
        return [
            ev(0, "note_on", "a", 60, 120),
            ev(5, "note_on", "b", 60, 120),
            ev(500, "note_off", "a", 60),
            ev(510, "note_off", "b", 60),
        ]

    def test_clip_mode_reports_overflow(self):
        bank = BankBuilder(self.tmp, hard_level=0.95, release=False)
        manifest = bank.manifest(on_peak_overflow="clip", peak_limit=0.9)
        result = RenderEngine(manifest, self._events()).render()
        self.assertGreater(result["peak"]["overflow_frames"], 0)
        # Float mix is untouched by clip mode; int16 conversion does the clamp.
        self.assertGreater(
            max(abs(v) for ch in result["mix"] for v in ch), 0.9
        )
        self.assertTrue(any("clipped" in w for w in result["report"]["global_warnings"]))

    def test_scale_mode_keeps_within_limit(self):
        bank = BankBuilder(self.tmp, hard_level=0.95, release=False)
        manifest = bank.manifest(on_peak_overflow="scale", peak_limit=0.9)
        result = RenderEngine(manifest, self._events()).render()
        self.assertLess(result["peak"]["scale_factor"], 1.0)
        self.assertTrue(
            all(abs(v) <= 0.9 + 1e-9 for ch in result["mix"] for v in ch)
        )

    def test_error_mode_skips_wav_but_report_keeps_details(self):
        bank = BankBuilder(self.tmp, hard_level=0.95, release=False)
        manifest = bank.manifest(on_peak_overflow="error", peak_limit=0.9)
        result = RenderEngine(manifest, self._events()).render()
        self.assertGreater(result["peak"]["overflow_frames"], 0)
        self.assertTrue(any("error" in w for w in result["report"]["global_warnings"]))

    def test_ignore_mode_passes_values_through(self):
        bank = BankBuilder(self.tmp, hard_level=0.95, release=False)
        manifest = bank.manifest(on_peak_overflow="ignore", peak_limit=0.9)
        result = RenderEngine(manifest, self._events()).render()
        self.assertGreater(
            max(abs(v) for ch in result["mix"] for v in ch), 1.0
        )


class FadeTests(unittest.TestCase):
    def test_release_fade_avoids_discontinuity(self):
        with tempfile.TemporaryDirectory() as tmp:
            # Long enough that the note-off at frame 500 lands well inside the
            # body, before any natural-end fade.
            bank = BankBuilder(tmp, release=False, press_seconds=0.5)
            manifest = bank.manifest(release_fade_ms=10)
            events = [ev(0, "note_on", "a", 60, 80), ev(500, "note_off", "a", 60)]
            result = RenderEngine(manifest, events).render()
            mix = result["mix"][0]
            fade = int(0.010 * SR)  # 160 frames
            # Note-off at 500 plus the exact 160-frame release fade.
            self.assertGreaterEqual(len(mix), 500 + fade)

            def rms(lo, hi):
                window = mix[lo:hi]
                return math.sqrt(sum(x * x for x in window) / len(window))

            # Energy must fall steadily through the release fade.
            before = rms(460, 500)
            mid = rms(500, 500 + fade // 2)
            end = rms(500 + fade - 8, 500 + fade + 8)
            self.assertGreater(before, mid)
            self.assertGreater(mid, end)
            self.assertLess(end, 0.02)
            # Nothing sounds after the fade completes.
            self.assertTrue(all(abs(x) < 1e-9 for x in mix[500 + fade + 2:]))

    def test_natural_end_fade_to_silence(self):
        with tempfile.TemporaryDirectory() as tmp:
            bank = BankBuilder(tmp, release=False, press_seconds=0.05)
            manifest = bank.manifest(end_fade_ms=8)
            events = [ev(0, "note_on", "a", 60, 80)]
            result = RenderEngine(manifest, events).render()
            # The final frames sit at the tail of the fade (gain -> 0).
            tail = result["mix"][0][-4:]
            self.assertTrue(all(abs(v) < 0.02 for v in tail))
            # The WAV ends on the explicit closing zero frame of the fade.
            self.assertEqual(result["mix"][0][-1], 0.0)


class EdgeCaseTests(unittest.TestCase):
    def test_zero_fades_render_cleanly(self):
        with tempfile.TemporaryDirectory() as tmp:
            bank = BankBuilder(tmp, release=False)
            manifest = bank.manifest(release_fade_ms=0, end_fade_ms=0)
            events = [ev(0, "note_on", "a", 60, 80), ev(100, "note_off", "a", 60)]
            result = RenderEngine(manifest, events).render()
            # Zero-length fades mean an immediate stop, no crash, finite values.
            self.assertTrue(all(math.isfinite(x) for ch in result["mix"] for x in ch))
            self.assertTrue(all(x == 0.0 for x in result["mix"][0][101:]))

    def test_forced_mono_downmix_of_stereo_bank(self):
        with tempfile.TemporaryDirectory() as tmp:
            bank = BankBuilder(tmp, stereo_release=True)
            manifest = bank.manifest(output_channels=1)
            events = [
                ev(0, "note_on", "a", 60, 80),
                ev(100, "note_off", "a", 60),
            ]
            result = RenderEngine(manifest, events).render()
            self.assertEqual(result["channels"], 1)
            self.assertEqual(result["report"]["output_channels"], 1)

    def test_forced_stereo_upmix_of_mono_bank(self):
        with tempfile.TemporaryDirectory() as tmp:
            bank = BankBuilder(tmp, release=False)  # mono-only bank
            manifest = bank.manifest(output_channels=2)
            events = [ev(0, "note_on", "a", 60, 80), ev(200, "note_off", "a", 60)]
            result = RenderEngine(manifest, events).render()
            self.assertEqual(result["channels"], 2)
            # Mono material is duplicated identically into both channels.
            for x, y in zip(result["mix"][0], result["mix"][1]):
                self.assertEqual(x, y)

    def test_bank_without_release_samples(self):
        with tempfile.TemporaryDirectory() as tmp:
            bank = BankBuilder(tmp, release=False)
            manifest = bank.manifest()
            events = [
                ev(0, "note_on", "a", 60, 80),
                ev(100, "note_off", "a", 60),
            ]
            result = RenderEngine(manifest, events).render()
            off = result["report"]["events"][1]
            self.assertEqual(off["status"], "rendered")
            self.assertIn("release_unplayed:no_layer", off["warnings"])
            self.assertIsNone(off["release_resolution"]["sample_path"])

    def test_overflow_count_excludes_silent_tail(self):
        with tempfile.TemporaryDirectory() as tmp:
            bank = BankBuilder(tmp, release=False, hard_level=0.95)
            manifest = bank.manifest(on_peak_overflow="clip", peak_limit=0.9)
            events = [
                ev(0, "note_on", "a", 60, 120),
                ev(5, "note_on", "b", 60, 120),
                ev(300, "note_off", "a", 60),
                ev(310, "note_off", "b", 60),
            ]
            result = RenderEngine(manifest, events).render()
            # Overflow frames must lie inside the rendered region, never in the
            # zero-padded allocation beyond it.
            self.assertLessEqual(
                result["peak"]["overflow_frames"], result["frames"]
            )
            self.assertGreater(result["peak"]["overflow_frames"], 0)


class ManifestValidationTests(unittest.TestCase):
    def _write_manifest(self, tmp, payload, name="manifest.json"):
        path = os.path.join(tmp, name)
        with open(path, "w", encoding="utf-8") as fh:
            json.dump(payload, fh)
        return path

    def _base(self, **overrides):
        payload = {
            "sample_rate": SR,
            "samples": [
                {"path": "a.wav", "purpose": "press", "pitch": 60,
                 "vel_min": 1, "vel_max": 127}
            ],
        }
        payload.update(overrides)
        return payload

    def test_bad_velocity_range_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            payload = self._base()
            payload["samples"][0]["vel_max"] = 200
            path = self._write_manifest(tmp, payload)
            with self.assertRaises(ConfigError):
                load_manifest(path)

    def test_unknown_peak_mode_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = self._write_manifest(tmp, self._base(on_peak_overflow="nope"))
            with self.assertRaises(ConfigError):
                load_manifest(path)

    def test_non_positive_rate_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = self._write_manifest(tmp, self._base(sample_rate=0))
            with self.assertRaises(ConfigError):
                load_manifest(path)

    def test_negative_fade_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = self._write_manifest(tmp, self._base(release_fade_ms=-1))
            with self.assertRaises(ConfigError):
                load_manifest(path)


class CliTests(unittest.TestCase):
    def test_render_and_error_mode_exit_codes(self):
        from sampler.cli import main

        with tempfile.TemporaryDirectory() as tmp:
            bank = BankBuilder(tmp, hard_level=0.95, release=False)
            manifest_path = os.path.join(tmp, "manifest.json")
            with open(manifest_path, "w", encoding="utf-8") as fh:
                json.dump(
                    {
                        "sample_rate": SR,
                        "peak_limit": 0.9,
                        "on_peak_overflow": "error",
                        "samples": bank.samples,
                    },
                    fh,
                )
            events_path = os.path.join(tmp, "events.csv")
            with open(events_path, "w", encoding="utf-8") as fh:
                fh.write("time,type,id,pitch,velocity\n")
                fh.write("0,note_on,a,60,120\n")
                fh.write("5,note_on,b,60,120\n")
            out = os.path.join(tmp, "out.wav")
            code = main(["render", manifest_path, events_path, out])
            self.assertEqual(code, 2)
            self.assertFalse(os.path.exists(out))
            # Report is still written for inspection.
            self.assertTrue(os.path.exists(out + ".report.json"))

    def test_explain_exit_code_one_for_unreachable_pitch(self):
        from sampler.cli import main

        with tempfile.TemporaryDirectory() as tmp:
            bank = BankBuilder(tmp)
            manifest_path = os.path.join(tmp, "manifest.json")
            with open(manifest_path, "w", encoding="utf-8") as fh:
                json.dump(
                    {
                        "sample_rate": SR,
                        "max_pitch_shift_semitones": 1,
                        "samples": bank.samples,
                    },
                    fh,
                )
            self.assertEqual(
                main(["explain", manifest_path, "press", "64", "80"]), 1
            )
            self.assertEqual(
                main(["explain", manifest_path, "press", "60", "80"]), 0
            )


class EventFileTests(unittest.TestCase):
    def test_out_of_order_times_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "events.csv")
            with open(path, "w", encoding="utf-8") as fh:
                fh.write("time,type,id,pitch,velocity\n")
                fh.write("100,note_on,a,60,80\n")
                fh.write("50,note_off,a,60,\n")
            with self.assertRaises(ConfigError):
                load_events(path)

    def test_noteoff_velocity_optional(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "events.csv")
            with open(path, "w", encoding="utf-8") as fh:
                fh.write("time,type,id,pitch,velocity\n")
                fh.write("0,note_on,a,60,80\n")
                fh.write("10,note_off,a,60,\n")
            events = load_events(path)
            self.assertIsNone(events[1].velocity)


if __name__ == "__main__":
    unittest.main(verbosity=2)
