import csv
import json
import math
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import fixtures
from audiocutter.models import Cue, CueTask
from audiocutter.pipeline import run_batch
from audiocutter.pcm import (
    PCMBuffer,
    decode_source,
    read_wav,
    rms_db,
    tone_energy_ratio,
)
from audiocutter.planner import plan_tasks
from audiocutter.render import load_manifest
from audiocutter.sheet import Config
from audiocutter.cli import main as cli_main

SR = fixtures.SAMPLE_RATE


@unittest.skipUnless(shutil.which("ffmpeg"), "ffmpeg required")
class EndToEndTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        _, self.mov = fixtures.make_stereo_media(self.root, duration_s=6.0)

    def tearDown(self):
        self.tmp.cleanup()

    def _config(self, **overrides) -> Config:
        config = Config(
            source=self.mov,
            output_dir=self.root / "out",
            sample_rate=SR,
            channels=2,
        )
        for key, value in overrides.items():
            setattr(config, key, value)
        return config

    def _full_source(self, config: Config) -> PCMBuffer:
        return decode_source(config.source, config.output_dir / ".cache", SR, 2)

    def test_full_pipeline_sample_accurate_source_and_cues(self):
        config = self._config()
        # 1.0..3.0 with half-second margins -> local 0 = global 0.5s
        config.tasks = [
            CueTask(
                "take-01",
                start=1.0,
                end=3.0,
                pre_pad=0.5,
                post_pad=0.5,
                cues=[
                    Cue("ready", time=1.25, frequency=fixtures.CUE_FREQ),
                    Cue("mark", time=2.75, frequency=fixtures.CUE_FREQ),
                ],
            )
        ]
        summary = run_batch(config)
        self.assertTrue(summary.ok, msg=load_manifest(config))
        self.assertEqual((summary.success, summary.failed), (1, 0))

        wav_path = config.output_dir / "wav" / "take-01.wav"
        samples, rate, channels, frames = read_wav(wav_path)
        self.assertEqual((rate, channels), (SR, 2))
        # 0.5s..3.5s -> 3.0s of track (practice span 1.0..3.0 plus both margins)
        self.assertEqual(frames, int(3.0 * SR))

        pcm = self._full_source(config)
        plan = plan_tasks(config, pcm.frame_count)[0]
        segment = next(p for p in plan.parts if p.kind == "source")

        # Sample-exact source match: every non-cue frame equals decoded PCM.
        cue_local_frames = {
            (c.local_frame, c.local_frame + c.duration_frames) for c in plan.cues
        }

        def in_cue(frame_idx: int) -> bool:
            return any(a <= frame_idx < b for a, b in cue_local_frames)

        mismatches = 0
        for frame in range(frames):
            if in_cue(frame):
                continue
            local_base = frame * 2
            source_frame = segment.source_start_frame + (
                frame - segment.local_start_frame
            )
            source_base = source_frame * 2
            for ch in range(2):
                if abs(samples[local_base + ch] - pcm.samples[source_base + ch]) > 2e-4:
                    mismatches += 1
        self.assertEqual(mismatches, 0, "output diverges from decoded source frames")

        # Both generated cues detected at the exact local frames.
        for cue in plan.cues:
            window = samples[
                cue.local_frame * 2 : (cue.local_frame + cue.duration_frames) * 2
            ]
            # The cue window also contains the source bed; an unrelated
            # frequency measures ~1e-6, so 0.3 is a very safe detection line.
            self.assertGreater(
                tone_energy_ratio(window, 2, fixtures.CUE_FREQ, SR), 0.3
            )
            # The source's own 1 kHz pulses must not appear as our 2 kHz cue.
            self.assertLess(
                tone_energy_ratio(window, 2, fixtures.PULSE_FREQ, SR), 0.2
            )

        # Manifest + CSV tables exist and carry the local/global mapping.
        manifest = load_manifest(config)
        self.assertEqual(manifest["results"]["take-01"]["status"], "success")
        self.assertEqual(len(manifest["results"]["take-01"]["sha256"]), 64)
        cues_csv = list(csv.DictReader((config.output_dir / "cues.csv").open()))
        self.assertEqual(len(cues_csv), 2)
        row = next(r for r in cues_csv if r["cue_id"] == "ready")
        self.assertEqual(int(row["local_frame"]), int(0.75 * SR))
        self.assertEqual(int(row["global_frame"]), int(1.25 * SR))
        self.assertEqual(row["global_time_tc"], "00:00:01.250")
        tracks = list(csv.DictReader((config.output_dir / "tracks.csv").open()))
        self.assertEqual(tracks[0]["source_start_tc"], "00:00:00.500")
        self.assertTrue((config.output_dir / "plan.json").exists())

    def test_head_and_tail_padding_is_true_silence(self):
        config = self._config(edge_mode="pad")
        config.tasks = [
            CueTask("edge", start=0.3, end=5.7, pre_pad=0.6, post_pad=0.6)
        ]
        summary = run_batch(config)
        self.assertTrue(summary.ok)
        plan = plan_tasks(config, self._full_source(config).frame_count)[0]
        samples, *_ = read_wav(config.output_dir / "wav" / "edge.wav")
        for part in plan.parts:
            if part.kind != "silence":
                continue
            window = samples[
                part.local_start_frame * 2 : part.local_end_frame * 2
            ]
            self.assertEqual(rms_db(window), -math.inf)
        head = next(p for p in plan.parts if p.kind == "silence" and p.reason == "head_pad")
        self.assertEqual(head.local_end_frame, int(0.3 * SR))
        self.assertEqual(plan.global_start_frame, -int(0.3 * SR))

    def test_clamp_mode_cuts_instead_of_padding(self):
        config = self._config(edge_mode="clamp")
        config.tasks = [CueTask("edge", start=0.4, end=5.8, pre_pad=0.5)]
        summary = run_batch(config)
        self.assertTrue(summary.ok)
        plan = plan_tasks(config, self._full_source(config).frame_count)[0]
        self.assertTrue(all(p.kind == "source" for p in plan.parts))
        _, _, _, frames = read_wav(config.output_dir / "wav" / "edge.wav")
        self.assertEqual(frames, plan.output_frame_count)
        self.assertEqual(plan.global_start_frame, 0)

    def test_conflict_error_marks_both_tasks_but_renders_none_of_them(self):
        config = self._config(conflict_mode="error")
        config.tasks = [
            CueTask("a", start=1.0, end=2.0, post_pad=0.5),
            CueTask("b", start=2.2, end=3.0, pre_pad=0.5),
        ]
        summary = run_batch(config)
        self.assertFalse(summary.ok)
        self.assertEqual(summary.failed, 2)
        self.assertFalse((config.output_dir / "wav" / "a.wav").exists())
        self.assertFalse((config.output_dir / "wav" / "b.wav").exists())
        manifest = load_manifest(config)
        self.assertTrue(
            all(
                r["status"] == "failed" and r["stage"] == "plan"
                for r in manifest["results"].values()
            )
        )

    def test_conflict_trim_splits_and_renders_both(self):
        config = self._config(conflict_mode="trim")
        config.tasks = [
            CueTask("a", start=1.0, end=2.0, post_pad=0.5),
            CueTask("b", start=2.2, end=3.0, pre_pad=0.5),
        ]
        summary = run_batch(config)
        self.assertTrue(summary.ok)
        plans = {p.task.id: p for p in plan_tasks(config, SR * 6)}
        a_seg = next(p for p in plans["a"].parts if p.kind == "source")
        b_seg = next(p for p in plans["b"].parts if p.kind == "source")
        self.assertEqual(a_seg.source_end_frame, b_seg.source_start_frame)

    def test_resume_reuses_verified_track_and_rebuilds_single_failure(self):
        config = self._config()
        config.tasks = [
            CueTask("ok", start=1.0, end=2.0, cues=[Cue("c", time=1.5, frequency=fixtures.CUE_FREQ)]),
            CueTask(
                "bad", start=3.0, end=4.0,
                cues=[Cue("late", time=9.5, frequency=fixtures.CUE_FREQ)],
            ),
        ]
        first = run_batch(config)
        self.assertEqual((first.success, first.failed), (1, 1))
        good_wav = config.output_dir / "wav" / "ok.wav"
        self.assertTrue(good_wav.exists())
        first_mtime = good_wav.stat().st_mtime_ns

        # Fix only the bad row; the good row must be reused, not re-rendered.
        config.tasks[1].cues = [Cue("late", time=3.5, frequency=fixtures.CUE_FREQ)]
        second = run_batch(config, only={"bad"})
        self.assertTrue(second.ok)
        self.assertEqual(good_wav.stat().st_mtime_ns, first_mtime)
        manifest = load_manifest(config)
        self.assertTrue(manifest["results"]["ok"].get("reused"))
        self.assertEqual(manifest["results"]["bad"]["status"], "success")

        # Tamper with the WAV: verify must catch it, next build rebuilds.
        with good_wav.open("r+b") as handle:
            handle.seek(100)
            handle.write(b"\x00\x00")
        self.assertEqual(cli_main(["verify", str(self._write_sheet(config))]), 1)
        third = run_batch(config)
        self.assertTrue(third.ok)
        self.assertNotEqual(good_wav.stat().st_mtime_ns, first_mtime)

    def test_force_rebuild_replaces_everything(self):
        config = self._config()
        config.tasks = [CueTask("ok", start=1.0, end=2.0)]
        run_batch(config)
        wav = config.output_dir / "wav" / "ok.wav"
        mtime = wav.stat().st_mtime_ns
        run_batch(config, force=True)
        self.assertNotEqual(wav.stat().st_mtime_ns, mtime)

    def test_csv_sheet_loads_and_renders(self):
        csv_path = self.root / "sheet.csv"
        out_dir = self.root / "csv-out"
        csv_path.write_text(
            "id,start,end,pre_pad,post_pad,cues\n"
            "csv-1,1.0,2.0,0.25,0.25,ping@1.5|2000|0.05|-6|all\n",
            encoding="utf-8",
        )
        rc = cli_main(
            [
                "build",
                str(csv_path),
                "--source",
                str(self.mov),
                "--output-dir",
                str(out_dir),
            ]
        )
        self.assertEqual(rc, 0)
        self.assertTrue((out_dir / "wav" / "csv-1.wav").exists())

    def _write_sheet(self, config: Config) -> Path:
        path = self.root / "sheet.json"
        path.write_text(
            json.dumps(
                {
                    "source": str(config.source),
                    "output_dir": str(config.output_dir),
                    "sample_rate": SR,
                    "channels": 2,
                    "tasks": [
                        {
                            "id": t.id,
                            "start": t.start,
                            "end": t.end,
                            "pre_pad": t.pre_pad,
                            "post_pad": t.post_pad,
                            "cues": [
                                {
                                    "id": c.id,
                                    "time": c.time,
                                    "frequency": c.frequency,
                                }
                                for c in t.cues
                            ],
                        }
                        for t in config.tasks
                    ],
                }
            ),
            encoding="utf-8",
        )
        return path


@unittest.skipUnless(shutil.which("ffmpeg"), "ffmpeg required")
class SurroundCompatTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.media = fixtures.make_surround_media(self.root, duration_s=4.0)

    def tearDown(self):
        self.tmp.cleanup()

    def test_5_1_source_downmixes_to_stereo_and_keeps_all_channel_content(self):
        config = Config(
            source=self.media,
            output_dir=self.root / "out",
            sample_rate=SR,
            channels=2,
        )
        config.tasks = [
            CueTask(
                "sur",
                start=1.0,
                end=3.0,
                cues=[Cue("c", time=2.0, frequency=fixtures.CUE_FREQ)],
            )
        ]
        summary = run_batch(config)
        self.assertTrue(summary.ok, msg=load_manifest(config))
        samples, rate, channels, frames = read_wav(
            config.output_dir / "wav" / "sur.wav"
        )
        self.assertEqual((rate, channels, frames), (SR, 2, int(2.0 * SR)))

        # Down-mix channel compatibility is checked on the full decoded
        # stream: a short window's single DFT bin under-weights low
        # frequencies (bin spacing widens as the window shrinks).
        full_stereo = decode_source(
            self.media, self.root / "full-cache", SR, 2
        )
        for freq in fixtures.SURROUND_FREQS:
            self.assertGreater(
                tone_energy_ratio(full_stereo.samples, 2, freq, SR),
                0.02,
                f"channel content at {freq} Hz lost during 5.1->stereo",
            )

        # The cut track must still contain every source frequency, and the
        # generated stereo cue must sit on top of the down-mixed reference.
        for freq in fixtures.SURROUND_FREQS:
            self.assertGreater(
                tone_energy_ratio(samples, 2, freq, SR),
                0.005,
                f"{freq} Hz missing from cut track",
            )
        cue_window = samples[int(1.0 * SR) * 2 : int(1.1 * SR) * 2]
        # Window also carries the source bed/pulses, so the cue's correlation
        # share is diluted; an unrelated frequency still measures ~1e-6.
        self.assertGreater(
            tone_energy_ratio(cue_window, 2, fixtures.CUE_FREQ, SR), 0.3
        )


if __name__ == "__main__":
    unittest.main()

