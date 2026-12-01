import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from audiocutter.models import Cue, CueTask, Segment, Silence
from audiocutter.planner import plan_tasks
from audiocutter.sheet import Config
from audiocutter.timecode import (
    frames_to_timecode,
    parse_time,
    seconds_to_timecode,
    time_to_frame,
)

SR = 48000


def make_config(tmp: Path, **overrides) -> Config:
    config = Config(
        source=tmp / "src.mov",
        output_dir=tmp / "out",
        sample_rate=SR,
        channels=2,
    )
    for key, value in overrides.items():
        setattr(config, key, value)
    return config


class TimecodeTests(unittest.TestCase):
    def test_parse_seconds_and_timecode(self):
        self.assertAlmostEqual(parse_time("12.5"), 12.5)
        self.assertAlmostEqual(parse_time("00:01:02.250"), 62.25)
        self.assertAlmostEqual(parse_time("1:02"), 62.0)
        with self.assertRaises(ValueError):
            parse_time("")

    def test_roundtrip_and_frame_mapping(self):
        self.assertEqual(seconds_to_timecode(3661.5), "01:01:01.500")
        self.assertEqual(time_to_frame(1.0, SR), SR)
        self.assertEqual(time_to_frame(0.0005, SR), 24)  # half rounds up
        self.assertEqual(frames_to_timecode(SR // 2, SR), "00:00:00.500")


class PlanningTests(unittest.TestCase):
    def test_basic_span_and_cue_mapping(self):
        config = make_config(Path("/tmp/unused"))
        config.tasks = [
            CueTask(
                "t1",
                start=2.0,
                end=4.0,
                pre_pad=0.5,
                post_pad=0.5,
                cues=[Cue("c1", time=3.0)],
            )
        ]
        plans = plan_tasks(config, source_frames=SR * 10)
        plan = plans[0]
        self.assertTrue(plan.ok)
        # 2.0 - 0.5 = 1.5s through 4.5s -> 3.0s = 144000 frames
        self.assertEqual(plan.output_frame_count, int(3.0 * SR))
        self.assertEqual(plan.global_start_frame, int(1.5 * SR))
        cue = plan.cues[0]
        self.assertEqual(cue.global_frame, int(3.0 * SR))
        self.assertEqual(cue.local_frame, int(1.5 * SR))  # 3.0 - 1.5
        self.assertTrue(cue.inside_source)
        source_parts = [p for p in plan.parts if isinstance(p, Segment)]
        self.assertEqual(len(source_parts), 1)
        self.assertEqual(source_parts[0].source_start_frame, int(1.5 * SR))

    def test_head_padding_marks_silence_and_negative_global_start(self):
        config = make_config(Path("/tmp/unused"), edge_mode="pad")
        config.tasks = [
            CueTask("t1", start=0.5, end=1.0, pre_pad=1.0, post_pad=0.0)
        ]
        plans = plan_tasks(config, source_frames=SR * 5)
        plan = plans[0]
        self.assertTrue(plan.ok)
        silence = [p for p in plan.parts if isinstance(p, Silence)]
        self.assertEqual(len(silence), 1)
        self.assertEqual(silence[0].reason, "head_pad")
        self.assertEqual(silence[0].local_end_frame, int(0.5 * SR))
        self.assertEqual(plan.global_start_frame, -int(0.5 * SR))
        self.assertTrue(any("padded" in w for w in plan.warnings))

    def test_head_clamp_drops_margin_instead_of_padding(self):
        config = make_config(Path("/tmp/unused"), edge_mode="clamp")
        config.tasks = [
            CueTask("t1", start=0.5, end=1.0, pre_pad=1.0, post_pad=0.0)
        ]
        plans = plan_tasks(config, source_frames=SR * 5)
        plan = plans[0]
        self.assertTrue(plan.ok)
        self.assertFalse(any(isinstance(p, Silence) for p in plan.parts))
        segment = next(p for p in plan.parts if isinstance(p, Segment))
        self.assertEqual(segment.source_start_frame, 0)
        # 0..1.0s only — the 0.5s overshoot was cut, not padded
        self.assertEqual(plan.output_frame_count, SR)

    def test_tail_padding(self):
        config = make_config(Path("/tmp/unused"), edge_mode="pad")
        config.tasks = [CueTask("t1", start=4.5, end=5.5, post_pad=1.0)]
        plans = plan_tasks(config, source_frames=SR * 6)
        plan = plans[0]
        self.assertTrue(plan.ok)
        silence = [p for p in plan.parts if isinstance(p, Silence)]
        self.assertEqual(silence[0].reason, "tail_pad")
        self.assertEqual(silence[0].local_end_frame, plan.output_frame_count)
        self.assertEqual(plan.output_frame_count, int(2.0 * SR))

    def test_overlapping_tasks_error_by_default(self):
        config = make_config(Path("/tmp/unused"), conflict_mode="error")
        config.tasks = [
            CueTask("a", start=1.0, end=2.0, post_pad=0.5),
            CueTask("b", start=2.2, end=3.0, pre_pad=0.5),
        ]
        plans = plan_tasks(config, source_frames=SR * 5)
        self.assertEqual(len(plans), 2)
        for plan in plans:
            self.assertFalse(plan.ok)
            self.assertTrue(any("overlap" in e for e in plan.errors))

    def test_overlapping_tasks_trim_at_midpoint(self):
        config = make_config(Path("/tmp/unused"), conflict_mode="trim")
        config.tasks = [
            CueTask("a", start=1.0, end=2.0, post_pad=0.5),   # req end 2.5s
            CueTask("b", start=2.2, end=3.0, pre_pad=0.5),    # req start 1.7s
        ]
        plans = plan_tasks(config, source_frames=SR * 5)
        by_id = {p.task.id: p for p in plans}
        self.assertTrue(by_id["a"].ok)
        self.assertTrue(by_id["b"].ok)
        a_seg = next(p for p in by_id["a"].parts if isinstance(p, Segment))
        b_seg = next(p for p in by_id["b"].parts if isinstance(p, Segment))
        midpoint = (int(2.5 * SR) + int(1.7 * SR)) // 2
        self.assertEqual(a_seg.source_end_frame, midpoint)
        self.assertEqual(b_seg.source_start_frame, midpoint)
        self.assertTrue(any("conflict trim" in w for w in by_id["a"].warnings))

    def test_adjacent_no_overlap_needs_no_trim(self):
        config = make_config(Path("/tmp/unused"))
        config.tasks = [
            CueTask("a", start=1.0, end=2.0),
            CueTask("b", start=2.0, end=3.0),
        ]
        plans = plan_tasks(config, source_frames=SR * 5)
        self.assertTrue(all(p.ok for p in plans))

    def test_foreign_cue_leakage_is_warned_never_mixed(self):
        config = make_config(Path("/tmp/unused"))
        config.tasks = [
            CueTask("a", start=1.0, end=3.0, cues=[Cue("a1", time=2.0)]),
            CueTask("b", start=3.0, end=5.0, cues=[Cue("b1", time=4.0)]),
        ]
        plans = plan_tasks(config, source_frames=SR * 6)
        by_id = {p.task.id: p for p in plans}
        # b's source span starts at 3.0s and a's cue is at 2.0s: no warning.
        self.assertFalse(any("b1" in w for w in by_id["a"].warnings))
        # Add a genuinely intruding cue from a into b's span.
        config.tasks[0].cues.append(Cue("a2", time=3.5))
        plans = plan_tasks(config, source_frames=SR * 6)
        by_id = {p.task.id: p for p in plans}
        self.assertTrue(
            any("a2" in w and "NOT mixed" in w for w in by_id["b"].warnings)
        )
        # ...and b's plan contains only its own cue.
        self.assertEqual([c.id for c in by_id["b"].cues], ["b1"])

    def test_cue_outside_track_is_hard_error(self):
        config = make_config(Path("/tmp/unused"))
        config.tasks = [
            CueTask("a", start=1.0, end=2.0, cues=[Cue("late", time=9.0)])
        ]
        plan = plan_tasks(config, source_frames=SR * 10)[0]
        self.assertFalse(plan.ok)
        self.assertTrue(any("late" in e for e in plan.errors))

    def test_cue_in_padding_zone_is_warned_but_placed(self):
        config = make_config(Path("/tmp/unused"), edge_mode="pad")
        # Source ends at 5.0s; cue at 5.3s sits inside the 0.7s tail silence.
        config.tasks = [
            CueTask(
                "a", start=4.0, end=4.8, post_pad=0.7,
                cues=[Cue("late", time=5.3)],
            )
        ]
        plan = plan_tasks(config, source_frames=SR * 5)[0]
        self.assertTrue(plan.ok)
        cue = plan.cues[0]
        self.assertFalse(cue.inside_source)
        self.assertTrue(any("padding" in w for w in cue.warnings))
        self.assertGreaterEqual(cue.local_frame, 0)
        self.assertLess(cue.local_frame, plan.output_frame_count)

    def test_overlapping_generated_tones_warn(self):
        config = make_config(Path("/tmp/unused"))
        config.tasks = [
            CueTask(
                "a", start=1.0, end=3.0,
                cues=[
                    Cue("x", time=1.0, duration=0.2),
                    Cue("y", time=1.05, duration=0.2),
                ],
            )
        ]
        plan = plan_tasks(config, source_frames=SR * 5)[0]
        self.assertTrue(any("overlap" in w for w in plan.warnings))


if __name__ == "__main__":
    unittest.main()
