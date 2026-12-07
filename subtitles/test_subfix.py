#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""subfix 的单元测试。运行: python3 -m unittest 或 python3 test_subfix.py"""
import contextlib
import io
import json
import os
import tempfile
import unittest

import subfix


def make_cfg(**kw):
    base = dict(
        fps=subfix.FrameRate("25/1"),   # 1 帧 = 40ms, 便于手算
        min_frames=1,
        cps=subfix.Fraction(0),         # 默认不按字符数要求时长
        min_gap_frames=1,
        max_shift_frames=10,
    )
    base.update(kw)
    return subfix.Config(**base)


def run_solver(srt_text, cfg, cuts_ms=None):
    subs = subfix.parse_srt(srt_text)
    subfix.prepare(subs, cfg)
    subfix.solve(subs, cfg)
    subfix.apply_cut_rules(subs, cuts_ms or [], cfg)
    return subs


SRT_TWO = """1
00:00:00,400 --> 00:00:00,800
甲

2
00:00:00,840 --> 00:00:00,960
乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙
"""


class FrameRateTest(unittest.TestCase):
    def test_23976_known_values(self):
        fps = subfix.FrameRate("24000/1001")
        self.assertEqual(fps.ms_to_frame(1000), 24)
        self.assertEqual(fps.frame_to_ms(24), 1001)
        self.assertEqual(fps.ms_to_frame(2250), 54)
        self.assertEqual(fps.frame_to_ms(54), 2252)

    def test_roundtrip_on_frame_aligned_ms(self):
        fps = subfix.FrameRate("25/1")
        for f in (0, 1, 7, 100, 12345):
            self.assertEqual(fps.ms_to_frame(fps.frame_to_ms(f)), f)

    def test_bad_spec(self):
        with self.assertRaises(ValueError):
            subfix.FrameRate("23.976")


class SrtIoTest(unittest.TestCase):
    def test_text_and_linebreaks_preserved(self):
        text = "1\n00:00:00,000 --> 00:00:01,000\n第一行\n第二行\n\n" \
               "2\n00:00:02,000 --> 00:00:03,000\n<i>带标签</i>\n"
        subs = subfix.parse_srt(text)
        self.assertEqual(subs[0].lines, ["第一行", "第二行"])
        out = subfix.emit_srt(run_solver(text, make_cfg()), subfix.FrameRate("25/1"))
        self.assertIn("第一行\n第二行", out)
        self.assertIn("<i>带标签</i>", out)

    def test_char_metrics(self):
        self.assertEqual(subfix.count_chars(["你好 世界", "。"], "non_ws"), 5)
        self.assertEqual(subfix.count_chars(["你好 世界", "。"], "all"), 6)
        self.assertEqual(subfix.count_chars(["<i>你好</i>"], "non_ws"), 2)


class RuleTest(unittest.TestCase):
    def test_min_frames_extends_end(self):
        cfg = make_cfg(min_frames=15)
        subs = run_solver("1\n00:00:00,000 --> 00:00:00,400\n短\n", cfg)
        self.assertEqual((subs[0].s, subs[0].e), (0, 15))

    def test_cps_need_frames(self):
        # 12 字, 25fps, 18cps -> ceil(12*25/18) = 17 帧
        cfg = make_cfg(min_frames=1, cps=subfix.Fraction(18))
        subs = run_solver("1\n00:00:00,000 --> 00:00:00,400\n十一个字的句子一二三四五\n", cfg)
        self.assertEqual(subs[0].need_frames, 17)
        self.assertEqual(subs[0].e - subs[0].s, 17)

    def test_max_shift_bounds_respected(self):
        # 需要 20 帧但移动量只有 3 -> 失败并报缺帧
        cfg = make_cfg(min_frames=20, max_shift_frames=3)
        subs = run_solver("1\n00:00:00,000 --> 00:00:00,400\n短\n", cfg)
        self.assertTrue(subs[0].failed)
        self.assertEqual(subs[0].e - subs[0].s, 10)  # 保留原始受约束位置
        self.assertEqual(subs[0].deficit, 10)

    def test_gap_backshift_joint_range(self):
        # 乙需要 16 帧, 原地放不下 -> 把甲整体往前挤, 两段一起评估
        cfg = make_cfg(cps=subfix.Fraction(25), min_gap_frames=1,
                       max_shift_frames=10)
        subs = run_solver(SRT_TWO, cfg)
        a, b = subs
        self.assertEqual((a.s, a.e), (7, 17))    # 甲被整体前移 3 帧
        self.assertEqual((b.s, b.e), (18, 34))   # 乙获得完整 16 帧
        self.assertGreaterEqual(b.s - a.e, 1)    # 间隔保持
        self.assertFalse(b.failed)

    def test_unresolvable_keeps_original_and_reports_deficit(self):
        # 乙夹在两条锁定字幕之间, 需要 30 帧但只有 13 帧空间
        text = "1\n00:00:00,000 --> 00:00:00,400\n锁一\n\n" \
               "2\n00:00:00,440 --> 00:00:00,960\n" \
               + "中" * 30 + "\n\n" \
               "3\n00:00:01,000 --> 00:00:01,400\n锁三\n"
        cfg = make_cfg(cps=subfix.Fraction(25), min_gap_frames=1,
                       max_shift_frames=5, locked=frozenset({1, 3}))
        subs = run_solver(text, cfg)
        a, b, c = subs
        self.assertTrue(b.failed)
        self.assertEqual((b.s, b.e), (11, 24))   # 保留原始受约束位置
        self.assertEqual(b.deficit, 30 - 13)
        self.assertGreaterEqual(b.s - a.e, 1)    # 不与相邻句重叠
        self.assertGreaterEqual(c.s - b.e, 1)
        self.assertEqual((a.s, a.e), (0, 10))    # 锁定句未动
        self.assertEqual((c.s, c.e), (25, 35))

    def test_locked_preserved_and_conflict_reported(self):
        text = "1\n00:00:00,000 --> 00:00:00,400\n" + "锁" * 20 + "\n"
        cfg = make_cfg(cps=subfix.Fraction(25), locked=frozenset({1}))
        subs = run_solver(text, cfg)
        sub = subs[0]
        self.assertEqual((sub.s, sub.e), (0, 10))       # 保留
        self.assertEqual(sub.need_frames, 20)
        self.assertEqual(subfix.sub_status(sub), "locked_conflict")
        self.assertTrue(sub.manual)
        out = subfix.emit_srt(subs, cfg.fps)
        self.assertIn("00:00:00,000 --> 00:00:00,400", out)  # 原样导出

    def test_cut_snap(self):
        cfg = make_cfg(cut_window_frames=3, cut_action="snap")
        subs = run_solver("1\n00:00:00,960 --> 00:00:02,000\n句\n",
                          cfg, cuts_ms=[1000])
        self.assertEqual(subs[0].s, 25)  # 帧 24 贴到切点帧 25

    def test_cut_avoid(self):
        cfg = make_cfg(cut_window_frames=5, cut_action="avoid",
                       cut_avoid_frames=5)
        subs = run_solver("1\n00:00:00,960 --> 00:00:02,000\n句\n",
                          cfg, cuts_ms=[1000])
        self.assertEqual(subs[0].s, 20)  # 帧 24 移到切点前 5 帧

    def test_cut_unadjustable_goes_to_manual(self):
        # 距切点 1 帧, 但移动量不允许贴过去(切点在 10 帧外不允许? 用 shift=0)
        cfg = make_cfg(max_shift_frames=0, cut_window_frames=3,
                       cut_action="snap")
        subs = run_solver("1\n00:00:00,960 --> 00:00:02,000\n句\n",
                          cfg, cuts_ms=[1000])
        self.assertEqual(subs[0].s, 24)  # 没动
        self.assertTrue(subs[0].manual)
        self.assertTrue(any("无法调整" in n for n in subs[0].notes))


SAMPLE_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "sample")


class SampleTest(unittest.TestCase):
    """24000/1001 样品: 两句能挪开, 一句夹在锁定字幕间无法解决。"""

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        out_srt = os.path.join(cls.tmp.name, "out.srt")
        report_json = os.path.join(cls.tmp.name, "report.json")
        stdout = io.StringIO()
        with contextlib.redirect_stdout(stdout):
            rc = subfix.main([
                "--srt", os.path.join(SAMPLE_DIR, "sample.srt"),
                "--cuts", os.path.join(SAMPLE_DIR, "cuts.json"),
                "--config", os.path.join(SAMPLE_DIR, "config.json"),
                "--out", out_srt,
                "--report-json", report_json,
            ])
        assert rc == 0
        with open(out_srt, encoding="utf-8") as f:
            cls.out_srt = f.read()
        with open(report_json, encoding="utf-8") as f:
            cls.report = json.load(f)
        cls.stdout = stdout.getvalue()

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def item(self, index):
        return next(it for it in self.report["subtitles"] if it["index"] == index)

    def test_statuses(self):
        got = {it["index"]: it["status"] for it in self.report["subtitles"]}
        self.assertEqual(got, {1: "adjusted", 2: "adjusted", 3: "locked",
                               4: "failed", 5: "locked_conflict"})

    def test_fixable_two(self):
        one = self.item(1)
        self.assertEqual((one["new"]["start_frame"], one["new"]["end_frame"]),
                         (24, 39))          # 结尾延长到 15 帧可读时长
        self.assertEqual((one["new"]["start_ms"], one["new"]["end_ms"]),
                         (1001, 1627))
        two = self.item(2)
        self.assertEqual(two["new"]["start_frame"], 54)  # 贴到切点
        self.assertEqual(two["new"]["start_ms"], 2252)

    def test_unresolvable_middle(self):
        four = self.item(4)
        self.assertEqual(four["deficit_frames"], 27)     # 需 36 帧只有 9 帧
        self.assertEqual((four["new"]["start_ms"], four["new"]["end_ms"]),
                         (4500, 4900))                   # 原样保留
        self.assertIn(4, self.report["manual_review"])
        self.assertIn(5, self.report["manual_review"])

    def test_locked_verbatim_in_output(self):
        self.assertIn("00:00:03,600 --> 00:00:04,400", self.out_srt)
        self.assertIn("00:00:05,000 --> 00:00:05,600", self.out_srt)

    def test_text_preserved_in_output(self):
        with open(os.path.join(SAMPLE_DIR, "sample.srt"), encoding="utf-8") as f:
            src = subfix.parse_srt(f.read())
        out = subfix.parse_srt(self.out_srt)
        self.assertEqual([s.lines for s in src], [s.lines for s in out])

    def test_report_has_old_new_ms_and_frames(self):
        for it in self.report["subtitles"]:
            for side in ("old", "new"):
                for key in ("start_ms", "end_ms", "start_frame",
                            "end_frame", "duration_frames"):
                    self.assertIn(key, it[side])
            self.assertEqual(it["char_metric"], "non_ws")


if __name__ == "__main__":
    unittest.main()
