import sys as _sys
from pathlib import Path as _Path
_sys.path.insert(0, str(_Path(__file__).resolve().parent.parent))

import unittest

from chaptertool.mapping import build_plan, snap_to_frame
from chaptertool.model import Chapter, Segment
from chaptertool.probe import FramePoint, VideoProbe


def make_probe(times, *, base=0.0, last_end=None):
    """从一组相对帧时间构造 VideoProbe（pts_raw = rel + base）。"""
    frames = [
        FramePoint(index=i, pts_raw=t + base, rel=t, duration=0.0)
        for i, t in enumerate(times)
    ]
    intervals = [times[i + 1] - times[i] for i in range(len(times) - 1) if times[i + 1] > times[i]]
    median = sorted(intervals)[len(intervals) // 2] if intervals else 1 / 30
    return VideoProbe(
        path="synthetic.mp4", ffprobe="ffprobe", codec_name="h264", width=320, height=180,
        r_frame_rate="30/1", avg_frame_rate="30/1", container_start=base,
        format_duration=(times[-1] + median + base if times else base),
        base_pts=base, frames=frames,
        last_frame_end_rel=(last_end if last_end is not None else times[-1] + median),
        median_interval=median, streams=[],
    )


def seg(sid, os_, oe, ss=None, se=None, **kw):
    if ss is None:
        return Segment(id=sid, out_start=os_, out_end=oe, src_start=None, src_end=None, **kw)
    return Segment(id=sid, out_start=os_, out_end=oe, src_start=ss, src_end=se, **kw)


def ch(cid, title, start, end=None):
    return Chapter(id=cid, title=title, start=start, end=end)


# 24fps 网格覆盖 0..14s
GRID24 = [i / 24 for i in range(14 * 24 + 1)]


class TestSnap(unittest.TestCase):
    def test_nearest_and_tie_earlier(self):
        times = [0.0, 0.1, 0.2]
        self.assertEqual(snap_to_frame(times, 0.05)["frame_index"], 0)  # 平局取较早
        self.assertEqual(snap_to_frame(times, 0.051)["frame_index"], 1)
        s = snap_to_frame(times, 0.9)
        self.assertEqual(s["frame_index"], 2)
        self.assertTrue(s["clamped"])


class TestMapping(unittest.TestCase):
    def test_replay_same_source_two_jump_points(self):
        probe = make_probe(GRID24)
        segments = [
            seg("S1", 0, 4, 0, 4),
            seg("S2", 10, 14, 0, 4),  # 同一源区间重放
        ]
        plan = build_plan(probe, [ch("C1", "返场特写", 0, 4)], segments)
        self.assertFalse(plan["blocked"])
        self.assertEqual(plan["counts"]["mapping_pieces"], 2)
        self.assertEqual(len(plan["replay_groups"]), 1)
        rg = plan["replay_groups"][0]
        self.assertEqual([m["segment_id"] for m in rg["occurrences"]], ["S1", "S2"])
        frames = sorted(ec["frame_index"] for ec in plan["export_chapters"])
        self.assertIn(0, frames)            # 第一次：成片 0s -> 帧 0
        self.assertTrue(any(f >= 240 for f in frames))  # 重放：成片 10s -> 帧 240
        # 两条导出章节标题相同但位置不同，各自可跳转
        titles = [ec["title"] for ec in plan["export_chapters"]]
        self.assertEqual(titles.count("返场特写"), 2)
        # 每条章节都有正长度
        for ec in plan["export_chapters"]:
            self.assertGreater(ec["end_us"], ec["start_us"])

    def test_chapter_crossing_segments_mapped_piecewise(self):
        probe = make_probe(GRID24)
        segments = [seg("A", 0, 5, 0, 5), seg("B", 5, 10, 5, 10)]
        plan = build_plan(probe, [ch("CROSS", "跨段章节", 0, 10)], segments)
        pieces = plan["pieces"]
        self.assertEqual([p["segment_id"] for p in pieces], ["A", "B"])
        self.assertEqual(pieces[0]["piece_index"], 1)
        self.assertEqual(pieces[0]["piece_count"], 2)
        self.assertAlmostEqual(pieces[0]["snap_start_time"], 0.0, places=6)
        self.assertAlmostEqual(pieces[1]["snap_start_time"], 5.0, places=6)
        # 两个相邻导出章节起点严格递增
        starts = [ec["start_us"] for ec in plan["export_chapters"]]
        self.assertEqual(starts, sorted(starts) and starts)
        self.assertLess(starts[0], starts[1])

    def test_cutaway_transition_overlap_distinguished(self):
        probe = make_probe(GRID24)
        segments = [
            seg("S1", 0, 2, 0, 2),
            seg("T1", 2, 3),          # 无来源过场；与 S1/S2 端点相接，不算争用
            seg("S2", 3, 6, 2, 6),
            seg("S3", 4, 7, 3, 7),    # 与 S2 争用 [4,6)
        ]
        chapters = [
            ch("KEEP", "保留章节", 0, 2),
            ch("CUT", "完全剪掉", 20, 25),
        ]
        plan = build_plan(probe, chapters, segments, include_transitions=True)
        codes = {(f["code"], f["severity"]) for f in plan["findings"]}
        self.assertIn(("output_interval_overlap", "error"), codes)
        self.assertIn(("chapter_cut_away", "warning"), codes)
        self.assertIn(("sourceless_transition", "info"), codes)
        self.assertTrue(plan["blocked"])
        # 争用详情：只有 S2×S3 一对，重叠 [4,6)
        ov_pairs = [f["details"] for f in plan["findings"]
                    if f["code"] == "output_interval_overlap"]
        self.assertEqual(len(ov_pairs), 1)
        ov = ov_pairs[0]
        self.assertEqual({ov["a"], ov["b"]}, {"S2", "S3"})
        self.assertAlmostEqual(ov["overlap_start"], 4.0)
        self.assertAlmostEqual(ov["overlap_end"], 6.0)
        # 过场生成章节，首帧吸附到 2s
        t_ec = [ec for ec in plan["export_chapters"]
                if any(e.get("segment_id") == "T1" for e in ec["entries"])]
        self.assertEqual(len(t_ec), 1)
        self.assertAlmostEqual(t_ec[0]["start_time_sec"], 2.0, places=5)

    def test_same_frame_multiple_titles_merged_no_zero_length(self):
        # VFR：帧在 0 / 0.10 / 0.20 ...；两个章节起点 0 与 0.02 都吸附帧 0
        times = [round(i * 0.1, 6) for i in range(30)]
        probe = make_probe(times)
        segments = [seg("S1", 0, 3, 0, 3)]
        chapters = [ch("A", "标题甲", 0.0, 1.0), ch("B", "标题乙", 0.02, 1.5)]
        plan = build_plan(probe, chapters, segments)
        self.assertEqual(len(plan["same_frame_groups"]), 1)
        group = plan["same_frame_groups"][0]
        self.assertEqual(group["frame_index"], 0)
        self.assertEqual(group["titles"], ["标题甲", "标题乙"])
        # 导出只有一条合并章节
        self.assertEqual(len(plan["export_chapters"]), 1)
        ec = plan["export_chapters"][0]
        self.assertIn("标题甲", ec["title"])
        self.assertIn("标题乙", ec["title"])
        self.assertGreater(ec["end_us"], ec["start_us"])
        # 两条 piece 记录仍然各自保留
        self.assertEqual(len(plan["pieces"]), 2)

    def test_last_frame_boundary_never_zero_length(self):
        times = [0.0, 0.1, 0.2]  # 末帧 PTS=0.2，末帧结束估计 0.3
        probe = make_probe(times, last_end=0.3)
        segments = [seg("S1", 0, 0.3, 0, 0.3)]
        chapters = [ch("LAST", "末帧界线", 0.19, 0.3)]
        plan = build_plan(probe, chapters, segments)
        ec = plan["export_chapters"][-1]
        self.assertEqual(ec["frame_index"], 2)  # 吸附末帧
        self.assertGreater(ec["end_us"], ec["start_us"])
        self.assertGreaterEqual(ec["end_time_sec"] - ec["start_time_sec"], 0.05)

    def test_nonzero_start_normalized_by_default(self):
        base = 1.25
        raw = [base + i * 0.1 for i in range(20)]
        probe = make_probe([i * 0.1 for i in range(20)], base=base,
                           last_end=1.9 + 0.1)
        segments = [seg("S1", 0, 2.0, 0, 2.0)]
        chapters = [ch("C", "偏移片章节", 0.0, 2.0)]
        plan = build_plan(probe, chapters, segments, time_origin="first-frame")
        self.assertEqual(plan["coordinate"], "rel")
        self.assertTrue(any(f["code"] == "nonzero_start" for f in plan["findings"]))
        # 章节起点 0 -> 相对帧 0（原始 PTS 1.25，帧号 0）
        self.assertEqual(plan["export_chapters"][0]["frame_index"], 0)
        self.assertAlmostEqual(plan["export_chapters"][0]["start_time_sec"], 0.0)

        # container 坐标：表时间直接用原始 PTS
        plan_raw = build_plan(probe, [ch("C", "偏移片章节", 1.25, 3.25)], segments,
                              time_origin="container")
        self.assertEqual(plan_raw["coordinate"], "raw")
        self.assertEqual(plan_raw["export_chapters"][0]["frame_index"], 0)

    def test_speed_change_linear_mapping(self):
        probe = make_probe(GRID24)
        # 源 4s 压到成片 2s（比率 0.5）
        segments = [seg("S1", 0, 2, 0, 4)]
        plan = build_plan(probe, [ch("C", "变速", 2.0, 4.0)], segments)
        p = plan["pieces"][0]
        # 章节起点节目 2.0 -> 成片 1.0
        self.assertAlmostEqual(p["map_target_start"], 1.0, places=6)
        self.assertAlmostEqual(p["snap_start_time"], 1.0, places=4)


if __name__ == "__main__":
    unittest.main()
