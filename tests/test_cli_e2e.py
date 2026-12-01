import sys as _sys
from pathlib import Path as _Path
_sys.path.insert(0, str(_Path(__file__).resolve().parent.parent))

import json
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from chaptertool.cli import main as cli_main
from chaptertool.sample import build_sample_workspace
from chaptertool.verify import create_chaptered_copy
from chaptertool.ffmeta import write_ffmeta
from chaptertool.probe import find_binary

HAVE_FF = bool(shutil.which("ffmpeg") and shutil.which("ffprobe"))


@unittest.skipUnless(HAVE_FF, "需要本机 ffmpeg/ffprobe")
class TestCliEndToEnd(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="ct-test-", dir=tempfile.gettempdir()))
        self.ws = build_sample_workspace(self.tmp / "mini", full=False)

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_convert_with_copy_and_readback(self):
        out = self.tmp / "out"
        copy = out / "mini.chaptered.mp4"
        rc = cli_main([
            "convert", "--video", str(self.ws.video),
            "--chapters", str(self.ws.chapters_path),
            "--segments", str(self.ws.segments_path),
            "--outdir", str(out), "--copy", str(copy),
            "--include-transitions",
        ])
        self.assertEqual(rc, 0, "CLI convert 应返回 0")
        for name in ("report.md", "report.json", "mapping_table.csv",
                     "chapters.ffmeta", "verify.json"):
            self.assertTrue((out / name).exists(), f"缺少产物 {name}")
        self.assertTrue(copy.exists())

        verify = json.loads((out / "verify.json").read_text(encoding="utf-8"))
        self.assertTrue(verify["ok"], f"副本核对失败: {verify.get('errors')}")

        report = json.loads((out / "report.json").read_text(encoding="utf-8"))["plan"]
        expected_n = report["counts"]["export_chapters"]
        # 独立用 ffprobe 读回，不依赖工具自身的核对逻辑
        probe = subprocess.run(
            [find_binary("ffprobe"), "-v", "error", "-show_chapters", "-of", "json", str(copy)],
            capture_output=True, text=True, check=True,
        )
        chapters = json.loads(probe.stdout)["chapters"]
        self.assertEqual(len(chapters), expected_n)
        for c in chapters:
            self.assertGreater(float(c["end_time"]), float(c["start_time"]),
                               "读回章节不得为零长")
        # 带特殊符号的标题（迷你场景第一条为合并标题，含 \" & < > \\ ✨）
        titles = " | ".join(c["tags"]["title"] for c in chapters)
        self.assertIn("✨", titles)
        self.assertIn("\\z", titles)  # 反斜杠经转义往返后原样保留

        csv_text = (out / "mapping_table.csv").read_text(encoding="utf-8-sig")
        self.assertIn("snap_start_frame", csv_text)
        self.assertIn("chapter_piece", csv_text)

    def test_overlap_conflict_reported_and_no_success_copy(self):
        bad_ch = self.tmp / "bad_chapters.json"
        bad_seg = self.tmp / "bad_segments.json"
        bad_ch.write_text(json.dumps({"chapters": [
            {"id": "c1", "title": "冲突章", "start": 0, "end": 2}]}), encoding="utf-8")
        bad_seg.write_text(json.dumps({"segments": [
            {"id": "s1", "src_start": 0, "src_end": 2, "out_start": 0, "out_end": 2},
            {"id": "s2", "src_start": 0, "src_end": 2, "out_start": 0, "out_end": 2},
        ]}), encoding="utf-8")
        out = self.tmp / "conflict-out"
        copy = out / "should_not_exist.mp4"
        rc = cli_main([
            "convert", "--video", str(self.ws.video),
            "--chapters", str(bad_ch), "--segments", str(bad_seg),
            "--outdir", str(out), "--copy", str(copy),
        ])
        self.assertEqual(rc, 2, "区间争用应返回退出码 2")
        report = json.loads((out / "report.json").read_text(encoding="utf-8"))
        codes = [f["code"] for f in report["plan"]["findings"]]
        self.assertIn("output_interval_overlap", codes)
        self.assertFalse((out / "chapters.ffmeta").exists(), "校验失败不应导出章节文件")
        self.assertFalse(copy.exists(), "校验失败不应留下副本")
        # 原片未被改动（仍可探测、大小不变）
        self.assertEqual(self.ws.video.stat().st_size,
                        (self.tmp / "mini" / "final.mp4").stat().st_size)

    def test_verify_failure_cleans_stage_and_keeps_existing_dest(self):
        dest_dir = self.tmp / "copy-dest"
        dest_dir.mkdir()
        dest = dest_dir / "chaptered.mp4"
        # 预置一个“上一次成功的副本”哨兵
        dest.write_bytes(b"PREVIOUS-GOOD-COPY")
        meta = self.tmp / "c.ffmeta"
        write_ffmeta(meta, [{"title": "X", "start_us": 0, "end_us": 1_000_000}])

        fake_report = {"ok": False, "errors": ["模拟读回失败"], "checks": {}}
        with mock.patch("chaptertool.verify.verify_copy", return_value=fake_report):
            with self.assertRaises(Exception):
                create_chaptered_copy(
                    video=self.ws.video, ffmeta_path=meta, dest=dest,
                    expected_chapters=[{"title": "X", "start_us": 0, "end_us": 1_000_000}],
                    decode_check=False,
                )
        # 失败后目标路径不得被新副本替换，旧文件原样保留
        self.assertEqual(dest.read_bytes(), b"PREVIOUS-GOOD-COPY")
        leftovers = list(dest_dir.glob(".chaptertool-stage-*"))
        self.assertEqual(leftovers, [], "暂存目录必须清理干净")

    def test_sample_command_full_scenario(self):
        sample_dir = self.tmp / "sample"
        rc = cli_main(["sample", "--dir", str(sample_dir)])
        self.assertEqual(rc, 0, "sample 命令应自检通过")
        self.assertTrue((sample_dir / "build" / "report.md").exists())
        self.assertTrue((sample_dir / "build" / "final.chaptered.mp4").exists())
        self.assertTrue((sample_dir / "build_offset" / "final_offset.chaptered.mp4").exists())
        locate = list((sample_dir / "build" / "locate").glob("*.png"))
        self.assertGreaterEqual(len(locate), 9, "应导出关键锚点帧 PNG")
        # 报告里必须包含三类必备分类
        md = (sample_dir / "build" / "report.md").read_text(encoding="utf-8")
        self.assertIn("chapter_cut_away", md)
        self.assertIn("sourceless_transition", md)
        self.assertIn("replay_interval", md)
        self.assertIn("帧 669", md)


if __name__ == "__main__":
    unittest.main()
