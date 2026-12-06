"""端到端验收: 合成样例 -> 扫描 -> 按已知答案比对提示依据、声道与取样时间。"""

import json
import os
import tempfile
import unittest

from squeal.cli import main
from squeal.synth import build_demo_signals, write_demo_wav
from squeal.wavio import load_wav, write_wav


class AcceptanceTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.wav_path = os.path.join(self.tmp, "demo.wav")
        self.truth = write_demo_wav(self.wav_path)
        self.ref_path = os.path.join(self.tmp, "demo_refs.txt")
        from squeal.synth import demo_reference_text

        with open(self.ref_path, "w", encoding="utf-8") as fh:
            fh.write(demo_reference_text())

    def _scan(self, extra=None):
        report_dir = os.path.join(self.tmp, "report")
        clip_dir = os.path.join(self.tmp, "clips")
        argv = ["scan", self.wav_path, "--ref-file", self.ref_path,
                "--report-dir", report_dir, "--export-dir", clip_dir,
                "--pad", "0.25"]
        if extra:
            argv.extend(extra)
        rc = main(argv)
        self.assertEqual(rc, 0)
        with open(os.path.join(report_dir, "report.json"), encoding="utf-8") as fh:
            return json.load(fh), clip_dir

    def _matching_events(self, report, gt):
        """按时间重叠 + 声道 + 频段兼容找对应事件。"""
        hits = []
        for ev in report["events"]:
            if not (ev["start_time"] < gt.end and ev["end_time"] > gt.start):
                continue
            for side in ("left", "right"):
                tr = ev[side]
                if tr is None:
                    continue
                ch_idx = 0 if side == "left" else 1
                if ch_idx not in gt.channels:
                    continue
                if tr["freq_min"] < gt.freq_max and tr["freq_max"] > gt.freq_min:
                    hits.append((ev, tr, side))
        return hits

    def test_harmonic_long_tone_labeled_ambiguous(self):
        report, _ = self._scan()
        gt = next(g for g in self.truth if g.name == "harmonic-long-tone")
        hits = self._matching_events(report, gt)
        self.assertTrue(hits)
        for ev, tr, _side in hits:
            self.assertIn("harmonic", tr["labels"])
            self.assertIn("ref-overlap", tr["labels"])
            self.assertTrue(tr["verdict"].startswith("ambiguous"))
            # 取样时间应包住真实区间(允许窗级误差)。
            self.assertLess(tr["start_time"], gt.start + 0.15)
            self.assertGreater(tr["end_time"], gt.end - 0.15)

    def test_left_right_glides_are_separate_events_with_own_endpoints(self):
        report, _ = self._scan()
        left_gt = next(g for g in self.truth if g.name == "left-drifting-squeal")
        right_gt = next(g for g in self.truth if g.name == "right-drifting-squeal")

        left_hits = self._matching_events(report, left_gt)
        right_hits = self._matching_events(report, right_gt)
        self.assertTrue(left_hits and right_hits)

        left_event_ids = {ev["event_id"] for ev, _t, _s in left_hits}
        right_event_ids = {ev["event_id"] for ev, _t, _s in right_hits}
        # 一左一右错开,不能被并成同一个立体声事件。
        self.assertTrue(left_event_ids.isdisjoint(right_event_ids))

        for ev, tr, side in left_hits:
            self.assertEqual(side, "left")
            self.assertIsNone(ev["right"])
            self.assertIn("drifting", tr["labels"])
            self.assertGreater(tr["freq_max"] - tr["freq_min"], 300)
        for ev, tr, side in right_hits:
            self.assertEqual(side, "right")
            self.assertIsNone(ev["left"])

    def test_close_pair_split_despite_close_frequency(self):
        report, _ = self._scan()
        pairs = [g for g in self.truth if g.name.startswith("close-pair")]
        event_ids = []
        for gt in pairs:
            hits = self._matching_events(report, gt)
            self.assertTrue(hits, f"{gt.name} 未检出")
            event_ids.append({ev["event_id"] for ev, _t, _s in hits})
        self.assertNotEqual(event_ids[0], event_ids[1])
        self.assertTrue(event_ids[0].isdisjoint(event_ids[1]))

    def test_priority_events_are_feedback_like_only(self):
        report, _ = self._scan()
        for ev in report["events"]:
            for side in ("left", "right"):
                tr = ev[side]
                if tr and tr["verdict"].startswith("priority"):
                    self.assertNotIn("harmonic", tr["labels"])
                    self.assertNotIn("ref-overlap", tr["labels"])
                    self.assertNotIn("spike", tr["labels"])

    def test_clip_files_match_manifest_and_source_samples(self):
        report, clip_dir = self._scan()
        source = load_wav(self.wav_path)
        for clip in report["clips"]:
            clip_wav = load_wav(os.path.join(clip_dir, clip["clip_file"]))
            length = clip["clip_end_sample"] - clip["clip_start_sample"]
            self.assertEqual(clip_wav.n_frames, length)
            for ch in range(clip_wav.n_channels):
                self.assertEqual(
                    clip_wav.channels[ch],
                    source.channels[ch][clip["clip_start_sample"]: clip["clip_end_sample"]],
                )

    def test_source_file_never_modified(self):
        before = open(self.wav_path, "rb").read()
        self._scan()
        after = open(self.wav_path, "rb").read()
        self.assertEqual(before, after)

    def test_44k1_sample_rate_supported(self):
        path = os.path.join(self.tmp, "demo44.wav")
        write_demo_wav(path, 44100)
        rc = main(["scan", path, "--report-dir",
                   os.path.join(self.tmp, "r44")])
        self.assertEqual(rc, 0)


class SynthDeterminismTest(unittest.TestCase):
    def test_demo_signals_are_deterministic(self):
        (l1, r1), t1 = build_demo_signals()
        (l2, r2), t2 = build_demo_signals()
        self.assertEqual(l1, l2)
        self.assertEqual(r1, r2)
        self.assertEqual(t1, t2)


class CliErrorTest(unittest.TestCase):
    def test_bad_format_returns_error_code(self):
        tmp = tempfile.mkdtemp()
        bad = os.path.join(tmp, "bad.wav")
        write_wav(bad, 22050, ([1, 2, 3],))  # 22.05kHz 不被接受
        rc = main(["scan", bad])
        self.assertEqual(rc, 2)


if __name__ == "__main__":
    unittest.main()
