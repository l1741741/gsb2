"""时间线规划器测试：片头片尾边界、相邻消解、补静/裁切、冲突与局部映射。

所有样本数按 48kHz 网格手工推导，是「清单实际来源时间」的基准。
"""

import unittest

from cuepack.config import Config
from cuepack.model import Row
from cuepack.planner import plan_rows
from cuepack.timeutil import to_samples

SR = 48000


def cfg(**kw) -> Config:
    defaults = dict(sample_rate=SR, edge_policy="pad", adjacency_policy="trim",
                    adjacency_gap=0.0, cue_overlap="mix")
    defaults.update(kw)
    return Config(**defaults)


def row(id_, start, end, pb=1.0, pa=1.0, cue_at="start", cue="beep",
        extra_cues=None) -> Row:
    from cuepack.model import CueEventSpec
    return Row(
        id=id_, start=start, end=end, pad_before=pb, pad_after=pa,
        cue_spec=cue, cue_at=cue_at,
        extra_cues=extra_cues or [], line_no=1,
    )


def plans(rows_, duration=12.0, **cfg_kw):
    return {p.id: p for p in plan_rows(rows_, duration, cfg(**cfg_kw))}


class TestSingleRowGeometry(unittest.TestCase):
    def test_inside_window_trim_mapping(self):
        ps = plans([row("A", 2.0, 3.0, pb=0.5, pa=0.5)], duration=10.0,
                   edge_policy="trim", adjacency_policy="trim")
        p = ps["A"]
        self.assertTrue(p.ok, p.error)
        self.assertEqual(p.ideal_in_sample, to_samples(1.5, SR))   # 72000
        self.assertEqual(p.ideal_out_sample, to_samples(3.5, SR))  # 168000
        self.assertEqual((p.src_in_sample, p.src_out_sample), (72000, 168000))
        self.assertEqual(p.out_frames, 96000)
        self.assertEqual(p.src_place_offset, 0)
        self.assertEqual(p.silence_before_frames, 0)
        self.assertEqual(p.trimmed_before_frames, 0)
        cue = p.cue_plans[0]
        self.assertTrue(cue.mappable)
        self.assertEqual(cue.local_sample, 24000)  # start 2.0 - 理想起点 1.5
        self.assertAlmostEqual(cue.local_time, 0.5)
        self.assertAlmostEqual(cue.film_time, 2.0)
        # cue_at=end
        ps2 = plans([row("A", 2.0, 3.0, pb=0.5, pa=0.5, cue_at="end")], duration=10.0)
        self.assertEqual(ps2["A"].cue_plans[0].local_sample, 72000)  # 3.0-1.5=1.5s

    def test_head_overflow_pad_keeps_canonical_layout(self):
        ps = plans([row("H", 0.6, 2.0, pb=1.2, pa=1.0)], duration=10.0,
                   edge_policy="pad")
        p = ps["H"]
        self.assertTrue(p.ok, p.error)
        self.assertEqual(p.ideal_in_sample, to_samples(-0.6, SR))   # -28800
        self.assertEqual(p.ideal_out_sample, to_samples(3.0, SR))   # 144000
        self.assertEqual(p.src_in_sample, 0)
        self.assertEqual(p.src_out_sample, 144000)
        self.assertEqual(p.head_over_frames, 28800)
        self.assertEqual(p.silence_before_frames, 28800)       # 补 0.6s 静音
        self.assertEqual(p.out_frames, 172800)                  # 规范版式 3.6s
        self.assertEqual(p.src_place_offset, 28800)
        cue = p.cue_plans[0]
        self.assertEqual(cue.local_sample, 57600)               # 局部 1.2s = pb
        # 映射回全片
        self.assertEqual(p.source_sample_to_local(0), 28800)   # 源 t=0 落在局部 0.6s

    def test_head_overflow_trim_cuts_margin(self):
        ps = plans([row("H", 0.6, 2.0, pb=1.2, pa=1.0)], duration=10.0,
                   edge_policy="trim")
        p = ps["H"]
        self.assertTrue(p.ok, p.error)
        self.assertEqual(p.silence_before_frames, 0)
        self.assertEqual(p.trimmed_before_frames, 28800)
        self.assertEqual(p.out_frames, 144000)                # 成品从源 0 开始，3.0s
        self.assertEqual(p.src_place_offset, 0)
        self.assertEqual(p.cue_plans[0].local_sample, 28800)  # 提示点移到局部 0.6s

    def test_tail_overflow_pad_and_trim(self):
        rows_ = [row("T", 8.0, 9.0, pb=0.5, pa=1.5)]
        pp = plans(rows_, duration=10.0, edge_policy="pad")["T"]
        self.assertTrue(pp.ok, pp.error)
        self.assertEqual(pp.ideal_out_sample, to_samples(10.5, SR))  # 504000
        self.assertEqual(pp.tail_over_frames, 24000)                  # 0.5s
        self.assertEqual(pp.src_out_sample, 480000)
        self.assertEqual(pp.silence_after_frames, 24000)
        self.assertEqual(pp.out_frames, 144000)                       # 规范 3.0s
        # cue 默认 @start=8.0；理想起点 L=7.5 → 局部 0.5s = pb
        self.assertEqual(pp.cue_plans[0].local_sample, to_samples(0.5, SR))

        # cue_at=end=9.0 → 局部 (9.0-7.5)=1.5s
        pt_end = plans([row("T", 8.0, 9.0, pb=0.5, pa=1.5, cue_at="end")],
                       duration=10.0, edge_policy="pad")["T"]
        self.assertEqual(pt_end.cue_plans[0].local_sample, to_samples(1.5, SR))

        pt = plans(rows_, duration=10.0, edge_policy="trim")["T"]
        self.assertTrue(pt.ok, pt.error)
        self.assertEqual(pt.silence_after_frames, 0)
        self.assertEqual(pt.trimmed_after_frames, 24000)
        self.assertEqual(pt.out_frames, 120000)                       # 2.5s

    def test_anchor_outside_video_is_conflict(self):
        ps = plans([row("X", 11.0, 13.0, pb=0.2, pa=0.2)], duration=10.0)
        p = ps["X"]
        self.assertFalse(p.ok)
        self.assertEqual(p.error_code, "interval-out-of-video")


class TestAdjacency(unittest.TestCase):
    @staticmethod
    def A():
        return row("A", 3.0, 3.5, pb=0.5, pa=1.2)

    @staticmethod
    def B():
        return row("B", 4.0, 4.5, pb=1.0, pa=1.0)

    def test_trim_split_excludes_neighbor_anchor(self):
        ps = plans([self.A(), self.B()], duration=12.0,
                   edge_policy="trim", adjacency_policy="trim")
        a, b = ps["A"], ps["B"]
        self.assertTrue(a.ok, a.error)
        self.assertTrue(b.ok, b.error)
        # 共享切点 3.85s = 184800 样本（中点并夹在练习间隙 [3.5,4.0]）
        self.assertEqual(a.src_out_sample, 184800)
        self.assertEqual(b.src_in_sample, 184800)
        self.assertEqual(a.out_frames, 64800)    # [2.5,3.85] = 1.35s
        self.assertEqual(b.out_frames, 79200)   # [3.85,5.5] = 1.65s
        self.assertEqual(a.trimmed_after_frames, 40800)  # 0.85s 冲突余量
        self.assertEqual(b.trimmed_before_frames, 40800)
        # B 的提示/标记源时间 4.0s 落在 A 源段之外 → A 轨不可能包含
        self.assertIsNone(a.source_sample_to_local(to_samples(4.0, SR)))
        # A 的 3.0s 标记在 B 源段之外
        self.assertIsNone(b.source_sample_to_local(to_samples(3.0, SR)))
        # 各自锚点映射正确
        self.assertEqual(a.cue_plans[0].local_sample, 24000)  # 3.0-2.5=0.5
        self.assertEqual(b.cue_plans[0].local_sample, 7200)   # 4.0-3.85=0.15

    def test_pad_keeps_canonical_length_and_fills_silence(self):
        ps = plans([self.A(), self.B()], duration=12.0,
                   edge_policy="pad", adjacency_policy="pad")
        a, b = ps["A"], ps["B"]
        self.assertTrue(a.ok, a.error)
        self.assertTrue(b.ok, b.error)
        # A 规范长度 4.7-2.5=2.2s
        self.assertEqual(a.out_frames, 105600)
        self.assertEqual(a.silence_after_frames, 40800)
        self.assertEqual(a.trimmed_after_frames, 0)
        self.assertEqual(a.src_place_offset, 0)
        # B 规范长度 5.5-3.0=2.5s，前置 0.85s 静音
        self.assertEqual(b.out_frames, 120000)
        self.assertEqual(b.silence_before_frames, 40800)
        self.assertEqual(b.src_place_offset, 40800)
        self.assertEqual(b.cue_plans[0].local_sample, 48000)  # 规范局部 1.0s = pb
        # 补静段仍保留源坐标映射（规范轴连续）
        self.assertEqual(a.source_sample_to_local(to_samples(4.0, SR)), 72000)

    def test_overlapping_anchor_intervals_conflict(self):
        ps = plans([row("A", 2.0, 5.0, pb=0.1, pa=0.1),
                    row("B", 4.0, 6.0, pb=0.1, pa=0.1)], duration=12.0)
        self.assertFalse(ps["A"].ok)
        self.assertFalse(ps["B"].ok)
        self.assertEqual(ps["A"].error_code, "interval-overlap")
        self.assertEqual(ps["B"].error_code, "interval-overlap")

    def test_adjacency_gap_larger_than_physical_gap_conflicts(self):
        ps = plans([self.A(), self.B()], duration=12.0, adjacency_gap=1.0)
        self.assertFalse(ps["A"].ok)
        self.assertEqual(ps["A"].error_code, "adjacency-gap-conflict")
        self.assertFalse(ps["B"].ok)

    def test_cue_in_trimmed_region_is_unmappable(self):
        # A 的提示点放在 4.0s（被相邻裁切切掉的区域）
        a = row("A", 3.0, 3.5, pb=0.5, pa=1.2, cue_at="end+0.5")
        b = self.B()
        ps = plans([a, b], duration=12.0, adjacency_policy="trim")
        p = ps["A"]
        cp = p.cue_plans[0]
        self.assertFalse(cp.mappable)
        self.assertIsNone(cp.local_sample)
        self.assertAlmostEqual(cp.film_time, 4.0)


class TestCueEventMapping(unittest.TestCase):
    def test_multiple_cues_each_mapped(self):
        from cuepack.model import CueEventSpec
        extra = [
            CueEventSpec(cue_id="X:b", spec_raw="high", at_expr="end"),
            CueEventSpec(cue_id="X:c", spec_raw="double", at_expr="start+0.2"),
        ]
        r = row("X", 5.0, 6.0, pb=1.0, pa=1.0, extra_cues=extra)
        p = plans([r], duration=20.0)["X"]
        self.assertTrue(p.ok, p.error)
        self.assertEqual(len(p.cue_plans), 3)
        by_id = {c.cue_id: c for c in p.cue_plans}
        # 主 cue @start=5，理想起点 4 → 局部 1.0s
        self.assertEqual(by_id["X:cue1"].local_sample, 48000)
        # @end=6 → 局部 2.0s
        self.assertEqual(by_id["X:b"].local_sample, 96000)
        # @start+0.2=5.2 → 局部 1.2s
        self.assertEqual(by_id["X:c"].local_sample, 57600)


if __name__ == "__main__":
    unittest.main()
