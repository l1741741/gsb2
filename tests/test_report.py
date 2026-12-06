"""短样导出与清单一致性测试。"""

import csv
import os
import tempfile
import unittest

from squeal.detect import DetectConfig, run_detection
from squeal.report import clip_bounds, export_clips, write_manifest_csv
from squeal.wavio import load_wav, write_wav


def _make_wav(path, sr=48000, n_frames=48000):
    import math

    left = [int(8000 * math.sin(2 * math.pi * 2000 * i / sr)) for i in range(n_frames)]
    right = [int(4000 * math.sin(2 * math.pi * 3000 * i / sr)) for i in range(n_frames)]
    write_wav(path, sr, (left, right))


class ExportTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.src = os.path.join(self.tmp, "src.wav")
        _make_wav(self.src)
        self.wav = load_wav(self.src)
        cfg = DetectConfig(nfft=2048, hop=512, min_freq=500.0)
        self.tracks, self.events = run_detection(
            [self.wav.mono_float(0), self.wav.mono_float(1)], self.wav.sample_rate, cfg
        )
        self.assertGreaterEqual(len(self.events), 1)

    def test_pad_clamped_to_source_edges(self):
        ev = self.events[0]
        # 人为构造一个贴近文件头的事件边界。
        ev.left.start_sample = 100
        start, end = clip_bounds(ev, self.wav.sample_rate, self.wav.n_frames, 0.5)
        self.assertEqual(start, 0)
        self.assertLessEqual(end, self.wav.n_frames)

        ev.left.end_sample = self.wav.n_frames - 50
        start, end = clip_bounds(ev, self.wav.sample_rate, self.wav.n_frames, 0.5)
        self.assertEqual(end, self.wav.n_frames)
        self.assertGreaterEqual(start, 0)

    def test_clip_samples_match_manifest_bounds(self):
        out_dir = os.path.join(self.tmp, "clips")
        rows = export_clips(self.wav, self.events, out_dir, pad_seconds=0.25)
        manifest = os.path.join(self.tmp, "manifest.csv")
        write_manifest_csv(manifest, rows, self.wav.sample_rate)

        with open(manifest, encoding="utf-8") as fh:
            csv_rows = list(csv.DictReader(fh))
        self.assertEqual(len(csv_rows), sum(len(r["channels"]) for r in rows))

        for row in rows:
            clip_path = os.path.join(out_dir, row["clip_file"])
            clip = load_wav(clip_path)
            expected_len = row["clip_end_sample"] - row["clip_start_sample"]
            self.assertEqual(clip.n_frames, expected_len)
            # 短样内容必须与源文件对应区间逐样本一致(不重采样、不改写)。
            for ch in range(clip.n_channels):
                src_slice = self.wav.channels[ch][
                    row["clip_start_sample"] : row["clip_end_sample"]
                ]
                self.assertEqual(clip.channels[ch], src_slice)
            # 清单中同一事件的边界与短样文件名携带的起点一致。
            self.assertTrue(row["clip_file"].startswith(row["event_id"]))
            for csv_row in csv_rows:
                if csv_row["event_id"] == row["event_id"]:
                    self.assertEqual(int(csv_row["clip_start_sample"]),
                                     row["clip_start_sample"])
                    self.assertEqual(int(csv_row["clip_end_sample"]),
                                     row["clip_end_sample"])
                    self.assertEqual(csv_row["clip_file"], row["clip_file"])

    def test_same_event_identical_bounds_across_repeated_export(self):
        rows1 = export_clips(self.wav, self.events,
                             os.path.join(self.tmp, "a"), 0.3)
        rows2 = export_clips(self.wav, self.events,
                             os.path.join(self.tmp, "b"), 0.3)
        self.assertEqual(
            [(r["event_id"], r["clip_start_sample"], r["clip_end_sample"]) for r in rows1],
            [(r["event_id"], r["clip_start_sample"], r["clip_end_sample"]) for r in rows2],
        )


if __name__ == "__main__":
    unittest.main()
