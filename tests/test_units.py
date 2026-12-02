"""Offline unit tests: no ffmpeg needed.

Run with ``python3 -m unittest discover -s tests`` from the repository root.
Integration tests that require ffmpeg live in ``test_integration.py``.
"""

from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest
from fractions import Fraction

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from avdelivery.errors import ManifestError, PlanError  # noqa: E402
from avdelivery.languages import match_scope, normalize_language, output_tag  # noqa: E402
from avdelivery.manifest import load_manifest  # noqa: E402
from avdelivery.planner import _resolve_segment  # noqa: E402
from avdelivery.manifest import ClipSpec, OutputTrack  # noqa: E402
from avdelivery.media import MediaInfo, StreamInfo  # noqa: E402
from avdelivery.timecode import (  # noqa: E402
    frames_to_samples,
    parse_rate,
    parse_seconds,
    round_half_up,
)


class TimecodeTests(unittest.TestCase):
    def test_rate_parsing(self):
        self.assertEqual(parse_rate("30000/1001"), Fraction(30000, 1001))
        self.assertEqual(parse_rate("25"), Fraction(25))
        self.assertEqual(parse_rate(24), Fraction(24))
        self.assertEqual(parse_rate(23.976), Fraction(2997, 125))

    def test_rate_rejects_zero(self):
        with self.assertRaises(ValueError):
            parse_rate("0/1")
        with self.assertRaises(ValueError):
            parse_rate("abc")

    def test_seconds_are_exact(self):
        self.assertEqual(parse_seconds("0.1"), Fraction(1, 10))
        self.assertEqual(parse_seconds(1.5), Fraction(3, 2))

    def test_round_half_up(self):
        self.assertEqual(round_half_up(Fraction(1, 2)), 1)
        self.assertEqual(round_half_up(Fraction(3, 2)), 2)
        self.assertEqual(round_half_up(Fraction(49, 100)), 0)

    def test_cumulative_boundaries_do_not_drift(self):
        """Cut points must follow the cumulative formula, not summed rounding."""
        fps = Fraction(30000, 1001)
        rate = 48000
        # 29.97 fps makes 1001 frames equal to a non-integral sample count
        # (1_603_201.6 samples), so per-segment rounding would drift.
        frames_per_clip = 1001
        clips = 1000
        naive = 0
        for index in range(1, clips + 1):
            boundary = frames_to_samples(index * frames_per_clip, rate, fps)
            self.assertEqual(
                boundary,
                round_half_up(Fraction(index * frames_per_clip * rate, 1) / fps),
            )
            naive += round_half_up(Fraction(frames_per_clip * rate, 1) / fps)
        cumulative = frames_to_samples(clips * frames_per_clip, rate, fps)
        # Naive per-segment rounding drifts by 400 samples over 1000 clips;
        # the cumulative formula is exact.
        self.assertEqual(naive - cumulative, 400)

    def test_per_segment_length_is_not_integral_at_29_97(self):
        fps = Fraction(30000, 1001)
        rate = 48000
        segment = Fraction(1001 * rate, 1) / fps
        self.assertNotEqual(segment.denominator, 1)
        self.assertEqual(round_half_up(segment), 1_603_202)


class LanguageTests(unittest.TestCase):
    def test_aliases_normalise_to_iso_639_2_t(self):
        for raw in ("zh", "zh-CN", "zho", "chi", "zh-Hans-CN"):
            language = normalize_language(raw)
            self.assertIsNotNone(language, raw)
            self.assertEqual(output_tag(language), "zho", raw)

    def test_region_is_preserved(self):
        self.assertEqual(normalize_language("zh-TW").region, "TW")
        self.assertEqual(normalize_language("zh-CN").region, "CN")
        self.assertIsNone(normalize_language("zh").region)

    def test_script_subtag_is_not_a_region(self):
        language = normalize_language("zh-Hans")
        self.assertIsNone(language.region)

    def test_unlabelled_tags(self):
        for raw in (None, "", "und", "unknown", "mul", "  "):
            self.assertIsNone(normalize_language(raw), repr(raw))

    def test_match_scopes(self):
        target = normalize_language("zh-CN")
        self.assertEqual(match_scope(target, normalize_language("zh-CN")), "exact")
        self.assertEqual(match_scope(target, normalize_language("zho")), "compatible")
        self.assertEqual(match_scope(target, normalize_language("zh-TW")),
                         "region_conflict")
        self.assertEqual(match_scope(target, normalize_language("en")), "other")

    def test_unknown_three_letter_code_matches_itself(self):
        language = normalize_language("xyz")
        self.assertIsNotNone(language)
        # A syntactically valid but unknown code still matches itself; with no
        # region on either side the scope is the region-agnostic "compatible".
        self.assertEqual(match_scope(language, normalize_language("xyz")),
                         "compatible")
        self.assertEqual(match_scope(language, normalize_language("zho")), "other")


def _stream(index, language=None, title=None, start=Fraction(0), default=False,
            kind="audio"):
    return StreamInfo(
        index=index, codec_type=kind, codec_name="aac",
        start_seconds=Fraction(start), duration_seconds=None,
        language_tag=language, title=title, is_default=default,
        sample_rate=48000, channels=1, initial_padding=0,
    )


def _media(*streams, video_start=Fraction(0)):
    video = _stream(0, kind="video", start=Fraction(video_start))
    return MediaInfo(path="x.mkv", streams=[video, *streams],
                     format_start_seconds=Fraction(0),
                     format_duration_seconds=None)


def _track(key="zh", tag="zho", default=True):
    return OutputTrack(key=key, language=normalize_language(tag), tag=tag,
                       system_tag=tag, title=tag, purpose="narration",
                       is_default=default, missing_policy="silence")


def _clip(**kwargs):
    return ClipSpec(clip_id="c", path="x.mkv", order=0, **kwargs)


class ResolutionTests(unittest.TestCase):
    def _resolve(self, media, clip, track, policy="silence"):
        warnings, decisions = [], []
        return _resolve_segment(media, clip, track, policy, warnings, decisions)

    def test_auto_match_by_language(self):
        media = _media(_stream(1, "eng"), _stream(2, "zho", "中文"))
        result = self._resolve(media, _clip(), _track())
        self.assertEqual(result.stream_index, 2)
        self.assertEqual(result.origin, "auto")
        self.assertFalse(result.missing)

    def test_auto_match_accepts_compatible_region(self):
        media = _media(_stream(1, "zho"))
        result = self._resolve(media, _clip(), _track(tag="zh-CN"))
        self.assertEqual(result.stream_index, 1)

    def test_two_same_language_tracks_need_a_choice(self):
        media = _media(_stream(1, "zho", "main"), _stream(2, "zho", "alt"))
        with self.assertRaises(PlanError) as context:
            self._resolve(media, _clip(), _track())
        self.assertEqual(context.exception.code, "same_language_tie")
        self.assertEqual(len(context.exception.details["candidates"]), 2)

    def test_unlabelled_only_track_needs_a_choice(self):
        media = _media(_stream(1, None, "mystery"))
        with self.assertRaises(PlanError) as context:
            self._resolve(media, _clip(), _track())
        self.assertEqual(context.exception.code, "ambiguous_language")
        self.assertEqual(context.exception.details["candidates"][0]["stream"], 1)

    def test_region_variant_alone_needs_a_choice(self):
        media = _media(_stream(1, "zho-TW"))
        with self.assertRaises(PlanError) as context:
            self._resolve(media, _clip(), _track(tag="zh-CN"))
        self.assertEqual(context.exception.code, "ambiguous_language")

    def test_missing_track_becomes_silence(self):
        media = _media(_stream(1, "eng"))
        result = self._resolve(media, _clip(), _track(), policy="silence")
        self.assertTrue(result.missing)
        self.assertIsNone(result.stream_index)
        self.assertEqual(result.missing_policy, "silence")

    def test_missing_track_stop_raises(self):
        media = _media(_stream(1, "eng"))
        with self.assertRaises(PlanError) as context:
            self._resolve(media, _clip(), _track(), policy="stop")
        self.assertEqual(context.exception.code, "missing_track_stop")

    def test_explicit_stream_wins_over_language(self):
        media = _media(_stream(1, "eng", "english"), _stream(2, "eng", "backup"))
        from avdelivery.manifest import ClipSelection
        clip = _clip(selections={"zh": ClipSelection(stream=2, allow_mismatch=True)})
        result = self._resolve(media, clip, _track())
        self.assertEqual(result.stream_index, 2)
        self.assertEqual(result.origin, "explicit")

    def test_explicit_foreign_language_requires_acknowledgement(self):
        from avdelivery.manifest import ClipSelection
        media = _media(_stream(1, "eng"))
        clip = _clip(selections={"zh": ClipSelection(stream=1)})
        with self.assertRaises(PlanError) as context:
            self._resolve(media, clip, _track())
        self.assertEqual(context.exception.code, "language_mismatch")

    def test_explicit_unlabelled_requires_acknowledgement(self):
        from avdelivery.manifest import ClipSelection
        media = _media(_stream(1, None))
        clip = _clip(selections={"zh": ClipSelection(stream=1)})
        with self.assertRaises(PlanError) as context:
            self._resolve(media, clip, _track())
        self.assertEqual(context.exception.code, "explicit_unlabelled")

    def test_explicit_silence(self):
        from avdelivery.manifest import ClipSelection
        media = _media(_stream(1, "zho"))
        clip = _clip(selections={"zh": ClipSelection(silence=True)})
        result = self._resolve(media, clip, _track())
        self.assertEqual(result.origin, "silence")
        self.assertFalse(result.missing)

    def test_title_selection(self):
        from avdelivery.manifest import ClipSelection
        media = _media(_stream(1, "zho", "primary"), _stream(2, "zho", "commentary"))
        clip = _clip(selections={"zh": ClipSelection(title_contains="comment")})
        result = self._resolve(media, clip, _track())
        self.assertEqual(result.stream_index, 2)


class ManifestValidationTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.media = os.path.join(self.directory.name, "clip.mkv")
        with open(self.media, "wb") as handle:
            handle.write(b"not really media")

    def _write(self, payload):
        path = os.path.join(self.directory.name, "manifest.json")
        payload.setdefault("version", 1)
        payload.setdefault("tracks", [
            {"tag": "zh-CN", "default": True},
            {"tag": "en-US", "default": False},
        ])
        payload.setdefault("clips", [{"id": "c", "path": "clip.mkv", "frames": 10}])
        with open(path, "w", encoding="utf-8") as handle:
            json.dump(payload, handle, ensure_ascii=False)
        return path

    def test_minimal_manifest_loads(self):
        manifest = load_manifest(self._write({}))
        self.assertEqual([track.key for track in manifest.tracks], ["zho", "eng"])
        self.assertEqual(manifest.default_track.key, "zho")

    def test_languages_key_is_accepted(self):
        path = self._write({"languages": [
            {"tag": "zh", "default": True},
            {"tag": "en", "default": False},
        ]})
        with open(path, encoding="utf-8") as handle:
            payload = json.load(handle)
        del payload["tracks"]
        with open(path, "w", encoding="utf-8") as handle:
            json.dump(payload, handle, ensure_ascii=False)
        manifest = load_manifest(path)
        self.assertEqual(len(manifest.tracks), 2)

    def test_exactly_one_default_required(self):
        with self.assertRaises(ManifestError):
            load_manifest(self._write({"tracks": [
                {"tag": "zh", "default": True},
                {"tag": "en", "default": True},
            ]}))

    def test_duplicate_track_id_rejected(self):
        with self.assertRaises(ManifestError):
            load_manifest(self._write({"tracks": [
                {"tag": "zh", "id": "a", "default": True},
                {"tag": "en", "id": "a", "default": False},
            ]}))

    def test_same_language_twice_needs_ids(self):
        with self.assertRaises(ManifestError):
            load_manifest(self._write({"tracks": [
                {"tag": "zh", "purpose": "narration", "default": True},
                {"tag": "zh", "purpose": "description", "default": False},
            ]}))

    def test_same_language_with_ids_is_allowed(self):
        manifest = load_manifest(self._write({"tracks": [
            {"tag": "zh", "id": "zh-narration", "purpose": "narration",
             "default": True},
            {"tag": "zh", "id": "zh-description", "purpose": "description",
             "default": False},
        ]}))
        self.assertEqual([track.key for track in manifest.tracks],
                         ["zh-narration", "zh-description"])

    def test_clip_track_key_can_be_language_when_unique(self):
        manifest = load_manifest(self._write({
            "clips": [{"id": "c", "path": "clip.mkv", "frames": 10,
                       "tracks": {"zh": {"stream": 1}}}],
        }))
        self.assertIn("zho", manifest.clips[0].selections)

    def test_missing_file_rejected(self):
        with self.assertRaises(ManifestError):
            load_manifest(self._write({
                "clips": [{"id": "c", "path": "absent.mkv", "frames": 10}],
            }))

    def test_frames_and_duration_are_exclusive(self):
        with self.assertRaises(ManifestError):
            load_manifest(self._write({
                "clips": [{"id": "c", "path": "clip.mkv", "frames": 10,
                           "duration": 1.0}],
            }))

    def test_unknown_missing_policy_rejected(self):
        with self.assertRaises(ManifestError):
            load_manifest(self._write({"missing_policy": "borrow"}))

    def test_audio_codec_must_fit_container(self):
        with self.assertRaises(ManifestError):
            load_manifest(self._write({
                "output": {"container": "mp4"},
                "audio": {"codec": "libopus"},
            }))

    def test_odd_dimensions_rejected(self):
        with self.assertRaises(ManifestError):
            load_manifest(self._write({
                "output": {"video": {"width": 1281, "height": 720}},
            }))


if __name__ == "__main__":
    unittest.main()
