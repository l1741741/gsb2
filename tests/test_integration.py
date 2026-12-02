"""End-to-end checks that require a working ffmpeg.

These are skipped automatically when ``ffmpeg``/``ffprobe`` are unavailable.
They generate their own tiny marker clips, so no fixtures are required.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from fractions import Fraction

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from avdelivery import selftest  # noqa: E402
from avdelivery.manifest import load_manifest  # noqa: E402
from avdelivery.media import Tools, probe_media  # noqa: E402
from avdelivery.planner import build_plan  # noqa: E402
from avdelivery.render import render  # noqa: E402
from avdelivery.verify import verify_output  # noqa: E402
from avdelivery.report import build_report  # noqa: E402

HAVE_FFMPEG = bool(shutil.which("ffmpeg") and shutil.which("ffprobe"))


def _make_clip(path: str, *, frames: int, fps: str, language_order=("zho", "eng"),
               missing: str | None = None, sample_rate: int = 48000) -> None:
    """Write one small source clip with distinct tone tracks."""
    import math
    import struct
    import wave

    duration = float(Fraction(frames, 1) / Fraction(fps))
    tones = {"zho": 600.0, "eng": 1200.0}
    inputs: list[str] = []
    for index, tag in enumerate(language_order):
        if tag == missing:
            continue
        wav_path = f"{path}.{tag}.wav"
        count = max(1, int(round(sample_rate * duration)))
        samples = [0.0] * count
        start = count // 5
        end = min(count, start + count // 5)
        for sample in range(start, end):
            samples[sample] = 0.4 * math.sin(
                2 * math.pi * tones[tag] * sample / sample_rate
            )
        with wave.open(wav_path, "wb") as handle:
            handle.setnchannels(1)
            handle.setsampwidth(2)
            handle.setframerate(sample_rate)
            handle.writeframes(b"".join(
                struct.pack("<h", int(value * 32767)) for value in samples
            ))
        inputs.append(wav_path)

    args = ["ffmpeg", "-nostdin", "-v", "error", "-y", "-f", "lavfi",
            "-i", f"color=c=black:s=96x54:r={fps}:d={duration:.6f}"]
    for wav_path in inputs:
        args += ["-i", wav_path]
    args += ["-map", "0:v"]
    for index in range(len(inputs)):
        args += ["-map", f"{index + 1}:a"]
    args += ["-frames:v", str(frames), "-c:v", "libx264", "-preset", "veryfast",
             "-crf", "32", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "128k"]
    for index, tag in enumerate(language_order):
        if tag == missing:
            continue
        args += [f"-metadata:s:a:{index}", f"language={tag}",
                 f"-metadata:s:a:{index}", f"title={tag}"]
    args += ["-y", path]
    subprocess.run(args, check=True, stdout=subprocess.DEVNULL,
                   stderr=subprocess.PIPE)


@unittest.skipUnless(HAVE_FFMPEG, "ffmpeg/ffprobe not available")
class PipelineTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tools = Tools.discover()

    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)

    def _manifest(self, clips, *, tracks=None):
        payload = {
            "version": 1,
            "tracks": tracks or [
                {"tag": "zh-CN", "title": "中文讲解", "purpose": "lecture",
                 "default": True},
                {"tag": "en-US", "title": "English", "purpose": "narration",
                 "default": False},
            ],
            "output": {"container": "mp4", "video": {
                "width": 96, "height": 54, "fps": "25", "preset": "veryfast",
                "crf": 32}},
            "audio": {"codec": "aac", "sample_rate": 48000, "channels": 1,
                      "bitrate": "128k"},
            "clips": clips,
        }
        path = os.path.join(self.directory.name, "manifest.json")
        with open(path, "w", encoding="utf-8") as handle:
            json.dump(payload, handle, ensure_ascii=False, indent=2)
        return path

    def test_render_and_verify(self):
        first = os.path.join(self.directory.name, "a.mkv")
        second = os.path.join(self.directory.name, "b.mkv")
        _make_clip(first, frames=25, fps="25")
        _make_clip(second, frames=25, fps="25",
                   language_order=("eng", "zho"))   # reversed track order
        manifest = load_manifest(self._manifest([
            {"id": "a", "path": "a.mkv", "frames": 25},
            {"id": "b", "path": "b.mkv", "frames": 25},
        ]))
        plan = build_plan(manifest, self.tools)
        self.assertEqual(plan.total_frames, 50)
        self.assertEqual(plan.total_samples, 96000)
        output = os.path.join(self.directory.name, "out.mp4")
        render(plan, self.tools, output)

        report = verify_output(manifest, self.tools, output)
        self.assertTrue(report.ok, [check.as_dict() for check in report.failures()])
        media = probe_media(self.tools, output)
        self.assertEqual(len(media.audio), 2)
        self.assertEqual(media.audio[0].language_tag.lower(), "zho")
        self.assertTrue(media.audio[0].is_default)
        self.assertFalse(media.audio[1].is_default)
        self.assertEqual(media.video[0].duration_seconds, Fraction(2))

    def test_exact_total_length_with_mixed_frame_counts(self):
        clips = []
        for index, frames in enumerate((7, 13, 11, 5)):
            name = f"clip{index}.mkv"
            _make_clip(os.path.join(self.directory.name, name),
                       frames=frames, fps="25")
            clips.append({"id": f"c{index}", "path": name, "frames": frames})
        manifest = load_manifest(self._manifest(clips))
        plan = build_plan(manifest, self.tools)
        self.assertEqual(plan.total_frames, 36)
        self.assertEqual(plan.total_samples, round(36 * 48000 / 25))
        output = os.path.join(self.directory.name, "out.mp4")
        render(plan, self.tools, output)
        media = probe_media(self.tools, output)
        self.assertEqual(media.video[0].duration_seconds, Fraction(36, 25))
        report = verify_output(manifest, self.tools, output)
        self.assertTrue(report.ok, [check.as_dict() for check in report.failures()])

    def test_missing_track_is_silence_and_reported(self):
        first = os.path.join(self.directory.name, "a.mkv")
        second = os.path.join(self.directory.name, "b.mkv")
        _make_clip(first, frames=25, fps="25")
        _make_clip(second, frames=25, fps="25", missing="eng")
        manifest = load_manifest(self._manifest([
            {"id": "a", "path": "a.mkv", "frames": 25},
            {"id": "b", "path": "b.mkv", "frames": 25},
        ]))
        plan = build_plan(manifest, self.tools)
        missing = plan.missing_segments()
        self.assertEqual([(m.clip_id, m.language_tag) for m in missing],
                         [("b", "eng")])
        output = os.path.join(self.directory.name, "out.mp4")
        render(plan, self.tools, output)
        report = build_report(plan, None, verify_output(manifest, self.tools, output))
        self.assertEqual(len(report["missing_tracks"]), 1)
        self.assertEqual(report["missing_tracks"][0]["language"], "eng")

    def test_refuses_to_overwrite(self):
        first = os.path.join(self.directory.name, "a.mkv")
        _make_clip(first, frames=10, fps="25")
        manifest = load_manifest(self._manifest([
            {"id": "a", "path": "a.mkv", "frames": 10},
        ]))
        plan = build_plan(manifest, self.tools)
        output = os.path.join(self.directory.name, "out.mp4")
        render(plan, self.tools, output)
        with self.assertRaises(Exception):
            render(plan, self.tools, output)


@unittest.skipUnless(HAVE_FFMPEG, "ffmpeg/ffprobe not available")
class SelfTestMatrixTests(unittest.TestCase):
    def test_selftest_scenarios_pass(self):
        tools = Tools.discover()
        with tempfile.TemporaryDirectory() as directory:
            result = selftest.run_selftest(tools, directory)
        names = [scenario["scenario"] for scenario in result["scenarios"]]
        self.assertEqual(names, ["order", "cut", "missing", "offset",
                                 "conflict", "unlabelled", "stop"])
        failures = [
            scenario for scenario in result["scenarios"] if not scenario["ok"]
        ]
        self.assertEqual(failures, [], failures)
        self.assertTrue(result["ok"])


if __name__ == "__main__":
    unittest.main()
