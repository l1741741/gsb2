import sys as _sys
from pathlib import Path as _Path
_sys.path.insert(0, str(_Path(__file__).resolve().parent.parent))

import json
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

from chaptertool.ffmeta import render_ffmeta, write_ffmeta
from chaptertool.probe import find_binary


@unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "需要本机 ffmpeg/ffprobe")
class TestFFMetaRoundTrip(unittest.TestCase):
    def test_special_titles_round_trip_exactly(self):
        ffmpeg = find_binary("ffmpeg")
        ffprobe = find_binary("ffprobe")
        tricky = [
            '第一章：开场 "序曲" & 高光 <A→B> ✨',
            r"反斜杠 \o/ 与 # = ; 符号",
            "emoji 🎬🎉 中文、引号\"q\"、尖括号<x>、and&amp?",
        ]
        expected = [
            {"title": tricky[0], "start_us": 0, "end_us": 1_000_000},
            {"title": tricky[1], "start_us": 1_000_000, "end_us": 2_000_000},
            {"title": tricky[2], "start_us": 2_000_000, "end_us": 3_000_000},
        ]
        with tempfile.TemporaryDirectory() as td:
            td = Path(td)
            video = td / "base.mp4"
            subprocess.run(
                [ffmpeg, "-v", "error", "-y", "-f", "lavfi",
                 "-i", "testsrc=duration=3:size=160x120:rate=30",
                 "-pix_fmt", "yuv420p", "-bf", "0", video],
                check=True,
            )
            meta = td / "chapters.ffmeta"
            write_ffmeta(meta, expected)
            raw = meta.read_text(encoding="utf-8")
            self.assertTrue(raw.startswith(";FFMETADATA1\n"))
            self.assertIn("\\\\o/", raw)  # 反斜杠已转义

            out = td / "chaptered.mp4"
            proc = subprocess.run(
                [ffmpeg, "-v", "error", "-y", "-i", str(video), "-i", str(meta),
                 "-map", "0:v", "-map_chapters", "1", "-c", "copy", out],
                capture_output=True, text=True,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr[-800:])
            probe = subprocess.run(
                [ffprobe, "-v", "error", "-show_chapters", "-of", "json", str(out)],
                capture_output=True, text=True, check=True,
            )
            chapters = json.loads(probe.stdout)["chapters"]
            self.assertEqual(len(chapters), 3)
            for i, exp in enumerate(expected):
                got_title = chapters[i]["tags"]["title"]
                self.assertEqual(got_title, exp["title"],
                                 msg=f"标题 {i} 往返不一致: {got_title!r}")
                self.assertGreater(float(chapters[i]["end_time"]),
                                   float(chapters[i]["start_time"]))

    def test_render_escapes_backslash_only(self):
        text = render_ffmeta([{"title": r"a\b", "start_us": 0, "end_us": 1000}])
        self.assertIn(r"title=a\\b", text)


if __name__ == "__main__":
    unittest.main()
