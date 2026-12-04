#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""alpha_match 核心规则单元测试（纯标准库 unittest，无需 ffmpeg）。

运行：
  python3 alpha_match/test_alpha_match.py -v
或：
  python3 -m unittest -v test_alpha_match
（在 alpha_match/ 目录下）
"""

import struct
import sys
import unittest
import zlib
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import alpha_match as am  # noqa: E402


class TestMatching(unittest.TestCase):
    def test_exact_same_index_with_offset_sign(self):
        times = [i / 30 for i in range(6)]
        rows, used, owner = am.match_timelines(times, times, offset=0.01, tolerance=0.05)
        self.assertEqual(len(rows), 6)
        for i, r in enumerate(rows):
            self.assertEqual(r.status, "matched")
            self.assertEqual(r.mask_index, i)
            # delta = color - (mask + offset) = -0.01
            self.assertAlmostEqual(r.delta, -0.01, places=6)
            self.assertAlmostEqual(r.mask_time_shifted, i / 30 + 0.01, places=6)
        self.assertEqual(sum(used), 6)
        self.assertEqual(owner, list(range(6)))

    def test_negative_offset_shifts_earlier(self):
        # 10ms < 半帧(16.7ms)：同序号匹配，delta 为正（遮罩时间被推早）。
        times = [i / 30 for i in range(4)]
        rows, _, _ = am.match_timelines(times, times, offset=-0.01, tolerance=0.05)
        for i, r in enumerate(rows):
            self.assertEqual(r.mask_index, i)
            self.assertAlmostEqual(r.delta, +0.01, places=6)

    def test_large_negative_offset_remaps_nearest_index(self):
        # 偏移 20ms > 半帧：最近遮罩序号整体前移一位，贪心+一次占用产生重映射。
        times = [i / 30 for i in range(4)]
        rows, used, _ = am.match_timelines(times, times, offset=-0.02, tolerance=0.05)
        self.assertEqual([r.mask_index for r in rows], [1, 2, 3, None])
        self.assertEqual([r.status for r in rows],
                         ["matched", "matched", "matched", "missing"])
        self.assertEqual(sum(used), 3)

    def test_equidistant_tie_picks_earlier_mask_deterministically(self):
        # 彩色在 0.1s；遮罩在 0.0 与 0.2s，等距 -> 必须取序号 0。
        rows, used, _ = am.match_timelines([0.1], [0.0, 0.2], offset=0.0, tolerance=0.2)
        r = rows[0]
        self.assertEqual(r.status, "matched")
        self.assertEqual(r.mask_index, 0)
        self.assertTrue(r.tie_break)
        self.assertTrue(used[0])
        self.assertFalse(used[1])
        # 再来一次结果必须完全一致（确定性）。
        rows2, _, _ = am.match_timelines([0.1], [0.0, 0.2], 0.0, 0.2)
        self.assertEqual(rows2[0].mask_index, r.mask_index)

    def test_two_consecutive_frames_compete_for_one_mask(self):
        # 15fps 遮罩时间点 [0, 1/15, 2/15]，加半帧偏移 1/60 后落在 30fps
        # 彩色网格的半帧位置上；容差 20ms 时，每对彩色帧共享一个遮罩，
        # 先到的彩色帧拿走它，后到者缺失并记录竞争。
        color = [0.0, 1 / 30, 2 / 30, 3 / 30]
        mask = [0.0, 1 / 15, 2 / 15]
        off = 1 / 60
        rows, used, owner = am.match_timelines(color, mask, off, tolerance=0.02)
        self.assertEqual([r.status for r in rows],
                         ["matched", "missing", "matched", "missing"])
        self.assertEqual([r.mask_index for r in rows if r.status == "matched"],
                         [0, 1])
        # C1 竞争 M0 失败；C3 竞争 M1 失败。
        self.assertEqual(rows[1].preferred_mask, 0)
        self.assertEqual(rows[1].reason, "mask_frames_already_used")
        self.assertTrue(rows[1].contested)
        self.assertEqual(rows[3].preferred_mask, 1)
        self.assertTrue(rows[3].contested)
        # 每个遮罩至多使用一次，owner 正确。
        self.assertEqual(owner[0], 0)
        self.assertEqual(owner[1], 2)
        self.assertIsNone(owner[2])
        self.assertEqual(used, [True, True, False])

    def test_wider_tolerance_reassigns_loser_to_next_mask(self):
        color = [0.0, 1 / 30, 2 / 30]
        mask = [0.0, 1 / 15, 2 / 15]
        rows, _, _ = am.match_timelines(color, mask, 1 / 60, tolerance=0.06)
        # C0->M0；C1 在 M0 被占后取 M1（距离 50ms <= 60ms），记 contested。
        self.assertEqual(rows[0].mask_index, 0)
        self.assertEqual(rows[1].status, "matched")
        self.assertEqual(rows[1].mask_index, 1)
        self.assertTrue(rows[1].contested)
        self.assertEqual(rows[1].preferred_mask, 0)

    def test_tolerance_exceeded(self):
        rows, _, _ = am.match_timelines([0.5], [0.0], 0.0, tolerance=0.1)
        self.assertEqual(rows[0].status, "missing")
        self.assertEqual(rows[0].reason, "tolerance_exceeded")

    def test_empty_mask_stream(self):
        rows, used, owner = am.match_timelines([0.0, 0.1], [], 0.0, 0.05)
        self.assertEqual(len(rows), 2)
        self.assertTrue(all(r.status == "missing" for r in rows))
        self.assertEqual(used, [])
        self.assertEqual(owner, [])
        self.assertEqual(rows[0].zone, "no_mask")

    def test_mask_audit_early_and_extra_runs(self):
        color = [0.0, 1 / 30]
        mask = [0.0, 1 / 30, 2 / 30, 3 / 30]
        rows, used, owner = am.match_timelines(color, mask, 0.0, 0.05)
        audit, runs = am.build_mask_audit(mask, 0.0, used, owner, color)
        cats = {m.mask_index: m.category for m in audit}
        self.assertEqual(cats[0], "matched")
        self.assertEqual(cats[1], "matched")
        self.assertEqual(cats[2], "extra_tail")
        self.assertEqual(cats[3], "extra_tail")
        extra = [r for r in runs if r["category"] == "extra_tail"]
        self.assertEqual(len(extra), 1)
        self.assertEqual((extra[0]["start_mask_index"], extra[0]["end_mask_index"]), (2, 3))
        self.assertEqual(extra[0]["count"], 2)

        # 遮罩整体早到：偏移 -0.1 后 M0/M1 落在彩色首帧之前。
        rows2, used2, owner2 = am.match_timelines(color, mask, -0.1, 0.05)
        audit2, runs2 = am.build_mask_audit(mask, -0.1, used2, owner2, color)
        early = [r for r in runs2 if r["category"] == "early_head"]
        self.assertTrue(early)
        self.assertEqual(early[0]["start_mask_index"], 0)

    def test_first_mismatch_priority(self):
        rows = [am.Row(color_index=0, color_time=0.0, delta=0.005, status="matched")]
        self.assertEqual(am.choose_first_mismatch(rows), (0, "timing_offset"))
        rows = [am.Row(color_index=0, color_time=0.0, status="matched"),
                am.Row(color_index=1, color_time=0.1, status="missing")]
        self.assertEqual(am.choose_first_mismatch(rows), (1, "missing"))
        rows = [am.Row(color_index=0, color_time=0.0, status="matched", contested=True)]
        self.assertEqual(am.choose_first_mismatch(rows), (0, "contention"))
        rows = [am.Row(color_index=0, color_time=0.0, status="matched", tie_break=True)]
        self.assertEqual(am.choose_first_mismatch(rows), (0, "equidistant_tie"))
        rows = [am.Row(color_index=0, color_time=0.0, status="matched")]
        self.assertEqual(am.choose_first_mismatch(rows), (0, "aligned"))


class TestGrayscale(unittest.TestCase):
    def test_lut_full_range_identity(self):
        lut = am.build_alpha_lut(0, 255, False)
        self.assertEqual(len(lut), 256)
        for g in (0, 1, 128, 235, 255):
            self.assertEqual(lut[g], g)

    def test_lut_limited_range(self):
        lut = am.build_alpha_lut(16, 235, False)
        self.assertEqual(lut[16], 0)
        self.assertEqual(lut[235], 255)
        self.assertEqual(lut[0], 0)       # 低于黑场钳到 0
        self.assertEqual(lut[255], 255)  # 高于白场钳到 255
        self.assertEqual(lut[128], 130)  # round-half-up

    def test_lut_invert(self):
        lut = am.build_alpha_lut(0, 255, True)
        self.assertEqual(lut[0], 255)
        self.assertEqual(lut[255], 0)
        self.assertEqual(lut[128], 127)

    def test_resolve_range_validation(self):
        ns = type("A", (), {"mask_range": "custom", "mask_black": 235, "mask_white": 16})()
        with self.assertRaises(am.ToolError) as cx:
            am.resolve_range(ns)
        self.assertIn("灰度范围非法", str(cx.exception))
        ns = type("A", (), {"mask_range": "custom", "mask_black": None, "mask_white": None})()
        with self.assertRaises(am.ToolError):
            am.resolve_range(ns)
        ns = type("A", (), {"mask_range": "limited", "mask_black": None, "mask_white": None})()
        self.assertEqual(am.resolve_range(ns), (16, 235))
        ns = type("A", (), {"mask_range": "full", "mask_black": None, "mask_white": None})()
        self.assertEqual(am.resolve_range(ns), (0, 255))


class TestPngAndPaths(unittest.TestCase):
    def test_png_rgba_roundtrip(self):
        w, h = 4, 3
        pixels = bytes([(x * 17 + y * 31) & 255 for y in range(h) for x in range(w)
                        for _ in range(3)])
        rgba = bytearray(w * h * 4)
        rgba[0::4] = pixels[0::3]
        rgba[1::4] = pixels[1::3]
        rgba[2::4] = pixels[2::3]
        rgba[3::4] = bytes((i * 7) & 255 for i in range(w * h))
        data = am.encode_png(w, h, bytes(rgba), 6)
        self.assertTrue(data.startswith(b"\x89PNG\r\n\x1a\n"))
        # 解码（本工具写出的 PNG 每扫描线 filter=0）
        pos, idat = 8, b""
        while pos < len(data):
            ln = struct.unpack(">I", data[pos:pos + 4])[0]
            typ = data[pos + 4:pos + 8]
            chunk = data[pos + 8:pos + 8 + ln]
            if typ == b"IDAT":
                idat += chunk
            pos += 12 + ln
        raw = zlib.decompress(idat)
        stride = w * 4
        decoded = b"".join(raw[y * (stride + 1) + 1:(y + 1) * (stride + 1)] for y in range(h))
        self.assertEqual(decoded, bytes(rgba))

    def test_encode_png_length_guard(self):
        with self.assertRaises(am.ToolError):
            am.encode_png(2, 2, b"", 6)

    def test_output_path_overlap_detection(self):
        import tempfile
        with tempfile.TemporaryDirectory() as td:
            root = Path(td).resolve()
            p = am.OutputPaths(
                out_dir=root, timeline=root / "x.csv", mask_timeline=root / "m.csv",
                report=root / "x.csv", preview=root / "p.png", rgba_dir=root / "rgba")
            with self.assertRaises(am.ToolError) as cx:
                am.validate_output_paths(p, root / "color.mp4", root / "mask.mov")
            self.assertIn("输出路径重叠", str(cx.exception))

            p2 = am.OutputPaths(
                out_dir=root / "color.mp4", timeline=root / "t.csv",
                mask_timeline=root / "m.csv", report=root / "r.json",
                preview=None, rgba_dir=root / "rgba")
            (root / "color.mp4").write_bytes(b"x")
            with self.assertRaises(am.ToolError) as cx2:
                am.validate_output_paths(p2, root / "color.mp4", root / "mask.mov")
            self.assertIn("输入素材重叠", str(cx2.exception))


if __name__ == "__main__":
    unittest.main(verbosity=2)
