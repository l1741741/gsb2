"""真实帧边界落帧与严格缺失测试 (合成帧表, 不依赖 ffmpeg)。"""

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from contact_sheet.curve import CurveEval, Sample  # noqa: E402
from contact_sheet.ffprobe import Frame, VideoInfo, FrameTable  # noqa: E402
from contact_sheet.mapping import (REASON_AFTER_END, REASON_BEFORE_START,  # noqa: E402
                                   REASON_NO_CURVE, duplicate_groups,
                                   resolve_slots, tail_events)


def make_table(pts, durations=None, duration=None):
    frames = []
    for i, p in enumerate(pts):
        dur = durations[i] if durations else None
        frames.append(Frame(index=i, pts=p, duration=dur))
    info = VideoInfo(path="x.mp4", width=320, height=240, duration=duration,
                     frames=frames)
    return FrameTable(info)


def ev(src, seg="s", speed=1.0):
    return CurveEval(src_time=src, speed=speed, segment_id=seg, kind="rate", u=0.5)


def resolve(table, requests, eps=1e-6):
    samples = [Sample(t=k * 0.1, sid=f"s{k}") for k in range(len(requests))]
    evals = {i: ev(t) if t is not None else None for i, t in enumerate(requests)}
    return resolve_slots(samples, evals, table, snap_eps=eps)


class MappingTests(unittest.TestCase):
    def test_cfr_intervals_and_boundary_ownership(self):
        # 30fps, 5 帧: pts = 0, 1/30, ..., 4/30; 片尾 5/30
        pts = [i / 30 for i in range(5)]
        table = make_table(pts, duration=5 / 30)
        # 区间中点落对应帧; 精确边界归新帧
        slots = resolve(table, [(i + 0.5) / 30 for i in range(5)] + [1 / 30])
        self.assertEqual([s.frame_index for s in slots[:5]], [0, 1, 2, 3, 4])
        self.assertEqual(slots[5].frame_index, 1)  # t == pts[1] -> 帧 1
        self.assertTrue(slots[5].near_boundary)

    def test_vfr_irregular_intervals(self):
        # VFR: 前 3 帧 1/30 间隔, 之后 2/30
        pts = [0.0, 1 / 30, 2 / 30, 4 / 30, 6 / 30]
        table = make_table(pts, durations=[1 / 30, 1 / 30, 2 / 30, 2 / 30, 2 / 30])
        slots = resolve(table, [0.05, 0.12, 0.2])
        # 0.05 在 [0, .0333)? 不: 0.05 > p1=.0333 且 < p2=.0667 -> F1
        self.assertEqual(slots[0].frame_index, 1)
        # 0.12 在 p3=.1333 之前、p2=.0667 之后 -> F2 区间 [.0667,.1333)
        self.assertEqual(slots[1].frame_index, 2)
        # 0.2 在 F3 区间 [.1333,.2) 端点? t=.2 == p4=.2 -> 归 F4
        self.assertEqual(slots[2].frame_index, 4)

    def test_missing_before_and_after_no_neighbor(self):
        pts = [0.0, 0.0333, 0.0667]
        table = make_table(pts, duration=0.1)
        slots = resolve(table, [-0.5, 0.05, 0.9])
        self.assertEqual(slots[0].status, "missing")
        self.assertEqual(slots[0].missing_reason, REASON_BEFORE_START)
        self.assertIsNone(slots[0].frame_index)
        self.assertEqual(slots[2].status, "missing")
        self.assertEqual(slots[2].missing_reason, REASON_AFTER_END)
        self.assertIsNone(slots[2].frame_index)
        # 中间正常
        self.assertEqual(slots[1].status, "ok")

    def test_no_curve_evaluation_none(self):
        table = make_table([0.0, 0.0333])
        samples = [Sample(t=1.0)]
        slots = resolve_slots(samples, {0: None}, table)
        self.assertEqual(slots[0].missing_reason, REASON_NO_CURVE)

    def test_duplicate_grouping_and_peers(self):
        table = make_table([i / 30 for i in range(10)], duration=1 / 3)
        # 三个请求都落在 F5 区间, 一个落 F6
        slots = resolve(table, [5.0 / 30 + 0.001, 5.0 / 30 + 0.002,
                                5.0 / 30 + 0.003, 6.0 / 30 + 0.001])
        self.assertEqual([s.frame_index for s in slots[:3]], [5, 5, 5])
        groups = duplicate_groups(slots)
        self.assertEqual(len(groups), 1)
        self.assertEqual(groups[0]["slots"], [1, 2, 3])
        self.assertEqual(slots[0].peer_slots, [2, 3])
        self.assertEqual(slots[3].peer_slots, [])

    def test_tail_events(self):
        table = make_table([0.0, 1 / 30, 2 / 30], duration=3 / 30)
        slots = resolve(table, [2 / 30 + 0.001, 1.0])
        events = tail_events(slots, table)
        kinds = {e["kind"] for e in events}
        self.assertIn("on_last_frame", kinds)
        self.assertIn("beyond_tail_missing", kinds)


if __name__ == "__main__":
    unittest.main()
