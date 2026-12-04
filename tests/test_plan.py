"""合片计划的纯逻辑测试: 重叠仲裁、完全覆盖、空档、开头降级、网格闭合、越界。"""

import json
import unittest
from fractions import Fraction
from pathlib import Path

from replaymerge.manifest import load_manifest
from replaymerge.plan import (
    GAP_HOLD,
    GAP_HOLD_FALLBACK,
    ITEM_GAP,
    ITEM_SOURCE,
    Options,
    STATUS_COVERED,
    STATUS_USED,
    build_plan,
)
from replaymerge.probe import MediaInfo, StreamInfo


def make_media(*, duration="10", has_audio=True, width=1280, height=720,
               fps="30/1", sr=48000, channels=2, openable=True, exists=True,
               error=None) -> MediaInfo:
    v = StreamInfo(
        index=0, codec_type="video", codec_name="h264",
        duration=Fraction(duration), width=width, height=height, pix_fmt="yuv420p",
        r_frame_rate=Fraction(fps), avg_frame_rate=Fraction(fps),
    )
    a = None
    if has_audio:
        a = StreamInfo(index=1, codec_type="audio", codec_name="aac",
                       duration=Fraction(duration), sample_rate=sr, channels=channels,
                       channel_layout="stereo" if channels == 2 else "mono")
    return MediaInfo(path=Path("fake.mp4"), exists=exists, openable=openable,
                     error=error, duration=Fraction(duration) if duration else None,
                     video=v, audio=a, streams=[s for s in (v, a) if s])


def write_manifest(tmp: Path, data: dict) -> Path:
    p = tmp / "manifest.json"
    p.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    return p


def seg(sid, file, origin, rin, rout, **extra):
    d = {"id": sid, "file": file, "origin": origin,
         "range": {"in": rin, "out": rout}}
    d.update(extra)
    return d


DEMO_MANIFEST = {
    "options": {"fps": 30, "audio_sample_rate": 48000, "audio_channels": 2},
    "segments": [
        seg("A", "sources/a.mp4", "0ms", "0ms", "4s"),
        seg("B", "sources/b.mp4", "3000ms", "0", "4"),
        seg("C", "sources/c.mp4", "17/2", "0", "7/2"),
    ],
}


class PlanTests(unittest.TestCase):
    def setUp(self):
        import tempfile
        self.tmp = Path(tempfile.mkdtemp(prefix="rm-test-plan-"))

    def build(self, data, media_list=None, options=None):
        path = write_manifest(self.tmp, data)
        manifest = load_manifest(path)
        if media_list is None:
            media_list = [make_media(duration="5") if s["id"] in ("A", "B")
                          else make_media(duration="4", has_audio=False)
                          for s in data["segments"]]
        return build_plan(manifest, options or Options(), media_list=media_list)

    def test_demo_case_plan_exact_grid_and_overlap(self):
        plan = self.build(DEMO_MANIFEST)
        self.assertTrue(plan.ok, plan.errors)
        self.assertEqual(plan.total_duration, Fraction(12))
        self.assertEqual(plan.total_frames, 360)
        self.assertEqual(plan.total_samples, 576000)

        kinds = [(it.kind, it.n_video, it.n_audio) for it in plan.items]
        self.assertEqual(kinds, [
            (ITEM_SOURCE, 120, 192000),   # A [0,4]
            (ITEM_SOURCE, 90, 144000),    # B 实际 [1,4] -> 目标 [4,7]
            (ITEM_GAP, 45, 72000),        # 缺口 [7,8.5]
            (ITEM_SOURCE, 105, 168000),   # C [8.5,12] 无音轨
        ])
        b = next(sp for sp in plan.segments if sp.seg_id == "B")
        self.assertEqual(b.status, STATUS_USED)
        self.assertEqual(b.eff_in, Fraction(1))
        self.assertEqual(b.eff_out, Fraction(4))
        self.assertEqual(b.eff_tl_start, Fraction(4))
        self.assertEqual(b.overlap_kept_by, "A")
        self.assertEqual(b.overlap_lost_start, Fraction(3))
        self.assertEqual(b.overlap_lost_end, Fraction(4))
        a = next(sp for sp in plan.segments if sp.seg_id == "A")
        self.assertIsNone(a.overlap_kept_by)
        self.assertEqual(plan.no_audio_segments, ["C"])
        self.assertEqual(len(plan.black_gaps), 1)
        self.assertEqual(plan.black_gaps[0].duration, Fraction(3, 2))
        # 时间原点默认 = 首个有效段起点
        self.assertEqual(plan.output_origin, Fraction(0))
        # 所有目标区间首尾相接且从 0 开始
        self.assertEqual(plan.items[0].out_start, Fraction(0))
        self.assertEqual(plan.items[-1].out_end, Fraction(12))

    def test_fully_covered_segment_marked(self):
        data = {"segments": [
            seg("A", "a.mp4", "0", "0", "10"),
            seg("B", "b.mp4", "2", "0", "2"),   # 采集轴 [2,4], 完全在 A [0,10] 内
        ]}
        media = [make_media(duration="10"), make_media(duration="2")]
        plan = self.build(data, media_list=media)
        self.assertTrue(plan.ok, plan.errors)
        status = {sp.seg_id: sp.status for sp in plan.segments}
        self.assertEqual(status["A"], STATUS_USED)
        self.assertEqual(status["B"], STATUS_COVERED)
        b = next(sp for sp in plan.segments if sp.seg_id == "B")
        self.assertEqual(b.covered_by, "A")
        # 时间线只有 A 一个源项, 没有 B 的项
        self.assertEqual([it.segment_index for it in plan.items], [0])
        self.assertEqual(plan.total_frames, 300)  # 10s @30

    def test_overlap_chain_trim_and_gap(self):
        data = {"segments": [
            seg("A", "a.mp4", "0", "0", "2"),    # [0,2]
            seg("B", "b.mp4", "1", "0", "3"),    # raw [1,4], 与 A 重叠 [1,2]
            seg("C", "c.mp4", "5", "0", "1"),    # [5,6], 与 B 间留 [4,5] 空档
        ]}
        media = [make_media(duration="2"), make_media(duration="3"), make_media(duration="1")]
        plan = self.build(data, media_list=media)
        self.assertTrue(plan.ok, plan.errors)
        b = next(sp for sp in plan.segments if sp.seg_id == "B")
        self.assertEqual((b.eff_in, b.eff_out), (Fraction(1), Fraction(3)))
        self.assertEqual((b.eff_tl_start, b.eff_tl_end), (Fraction(2), Fraction(4)))
        gap = plan.items[2]
        self.assertEqual(gap.kind, ITEM_GAP)
        self.assertEqual((gap.out_start, gap.out_end), (Fraction(4), Fraction(5)))
        self.assertEqual(gap.n_video, 30)
        self.assertEqual(plan.total_duration, Fraction(6))
        self.assertEqual(plan.total_frames, 180)

    def test_same_start_manifest_order_wins(self):
        data = {"segments": [
            seg("FIRST", "a.mp4", "0", "0", "2"),
            seg("SECOND", "b.mp4", "0", "0", "3"),  # 同起点, 清单在后
        ]}
        media = [make_media(duration="2"), make_media(duration="3")]
        plan = self.build(data, media_list=media)
        first, second = plan.segments
        self.assertEqual(first.status, STATUS_USED)
        self.assertEqual(second.status, STATUS_USED)
        # 后者裁掉与前者重叠的前 2s, 从 [2,3] 接上
        self.assertEqual(second.eff_tl_start, Fraction(2))
        self.assertEqual(second.eff_in, Fraction(2))
        self.assertEqual(second.overlap_kept_by, "FIRST")

    def test_leading_gap_hold_falls_back_to_black(self):
        data = {
            "timeline_start": "0",
            "options": {"gap_mode": "hold"},
            "segments": [seg("A", "a.mp4", "2s", "0", "1")],  # 内容在采集轴 [2,3]
        }
        plan = self.build(data, media_list=[make_media(duration="1")])
        self.assertTrue(plan.ok, plan.errors)
        lead = plan.items[0]
        self.assertEqual(lead.kind, ITEM_GAP)
        self.assertEqual(lead.strategy, GAP_HOLD_FALLBACK)
        self.assertIn("黑画面", lead.note)
        self.assertEqual(lead.n_video, 60)  # 2s @30
        self.assertEqual(plan.items[1].kind, ITEM_SOURCE)
        # 普通 hold 段策略保持 hold
        data2 = {
            "options": {"gap_mode": "hold"},
            "segments": [
                seg("A", "a.mp4", "0", "0", "1"),
                seg("B", "b.mp4", "3", "0", "1"),  # 缺口 [1,3]
            ],
        }
        plan2 = self.build(data2, media_list=[make_media(duration="1"), make_media(duration="1")])
        self.assertTrue(plan2.ok, plan2.errors)
        gap = next(it for it in plan2.items if it.kind == ITEM_GAP)
        self.assertEqual(gap.strategy, GAP_HOLD)
        self.assertEqual(gap.hold_from_seq, 0)
        self.assertEqual(gap.n_video, 60)  # 2s

    def test_timeline_start_after_content_is_error(self):
        data = {"timeline_start": "5", "segments": [seg("A", "a.mp4", "0", "0", "1")]}
        plan = self.build(data, media_list=[make_media(duration="1")])
        self.assertFalse(plan.ok)
        self.assertTrue(any("timeline_start" in e for e in plan.errors))

    def test_out_of_range_and_unopenable_reported(self):
        data = {"segments": [
            seg("A", "a.mp4", "0", "0", "9"),   # 素材只有 5s
            seg("B", "b.mp4", "0", "0", "1"),
        ]}
        media = [make_media(duration="5"), make_media(openable=False, exists=False,
                                                      error="moov not found")]
        plan = self.build(data, media_list=media)
        self.assertFalse(plan.ok)
        joined = "\n".join(plan.errors)
        self.assertIn("越界", joined)
        self.assertIn("打不开", joined)
        # 出错段状态为 error
        self.assertEqual(plan.segments[0].status, "error")
        self.assertEqual(plan.segments[1].status, "error")

    def test_cli_options_override_manifest(self):
        data = {"options": {"fps": 24, "gap_mode": "black"},
                "segments": [seg("A", "a.mp4", "0", "0", "1")]}
        plan = self.build(data, media_list=[make_media(duration="1", fps="30/1")],
                          options=Options(fps=Fraction(30), gap_mode=GAP_HOLD))
        self.assertEqual(plan.fps, Fraction(30))
        self.assertEqual(plan.gap_mode, GAP_HOLD)


if __name__ == "__main__":
    unittest.main()
