"""速度曲线计划解析、求值与诊断测试。"""

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from contact_sheet.curve import (PlanError, analyze_curve, load_plan,  # noqa: E402
                                 parse_times_csv)


def plan_dict(**over):
    d = {
        "samples": [0.0, 0.5, 1.0, 1.5, 2.0],
        "segments": [
            {"id": "fwd", "kind": "rate", "start": 0.0, "end": 1.0,
             "source_at_start": 0.0, "rate": 1.0},
            {"id": "hold", "kind": "freeze", "start": 1.0, "end": 1.5, "source": 3.0},
            {"id": "rev", "kind": "rate", "start": 1.5, "end": 2.0,
             "source_at_start": 3.0, "rate": -2.0},
        ],
    }
    d.update(over)
    return d


class CurveTests(unittest.TestCase):
    def test_rate_forward_reverse_freeze(self):
        p = load_plan(plan_dict())
        self.assertAlmostEqual(p.evaluate(0.25).src_time, 0.25)
        self.assertAlmostEqual(p.evaluate(0.25).speed, 1.0)
        # 停格段任意时刻都保持 3.0, 速度 0
        for t in (1.0, 1.25, 1.49):
            ev = p.evaluate(t)
            self.assertEqual(ev.segment_id, "hold")
            self.assertAlmostEqual(ev.src_time, 3.0)
            self.assertEqual(ev.speed, 0.0)
        # 倒放: 1.5 -> 3.0, rate -2; t=1.75 -> 2.5
        ev = p.evaluate(1.75)
        self.assertEqual(ev.segment_id, "rev")
        self.assertAlmostEqual(ev.src_time, 2.5)
        self.assertAlmostEqual(ev.speed, -2.0)

    def test_boundary_prefers_later_segment(self):
        p = load_plan(plan_dict())
        # t=1.0 是 fwd 终点也是 hold 起点 -> 归 hold
        self.assertEqual(p.evaluate(1.0).segment_id, "hold")
        # t=2.0 是最后一段终点 (闭区间)
        self.assertEqual(p.evaluate(2.0).segment_id, "rev")
        self.assertAlmostEqual(p.evaluate(2.0).src_time, 2.0)  # 3 + -2*0.5

    def test_uncovered_gap_returns_none_and_diagnosed(self):
        d = plan_dict()
        d["segments"][2]["end"] = 1.8
        d["samples"] = [0.0, 1.2, 1.9, 2.0]
        p = load_plan(d)
        self.assertIsNone(p.evaluate(1.9))
        diag = analyze_curve(p)
        gaps = [b for b in diag["breakpoints"] if b["type"] == "coverage_gap"]
        self.assertTrue(gaps and abs(gaps[0]["length"] - 0.2) < 1e-9)

    def test_mapping_jump_detected(self):
        # 前两段在边界处源时间连续; 第 2->3 段在 out=2 从源 1.0 跳到 5.0
        d = {
            "samples": [0.5, 1.5, 2.5],
            "segments": [
                {"id": "fwd", "kind": "rate", "start": 0.0, "end": 1.0,
                 "source_at_start": 0.0, "rate": 1.0},          # 段尾 S=1.0
                {"id": "hold", "kind": "freeze", "start": 1.0, "end": 2.0,
                 "source": 1.0},                                  # 起点 S=1.0 连续
                {"id": "jump", "kind": "rate", "start": 2.0, "end": 3.0,
                 "source_at_start": 5.0, "rate": -1.0},          # 边界跳到 5.0
            ],
        }
        p = load_plan(d)
        diag = analyze_curve(p)
        jumps = [b for b in diag["breakpoints"] if b["type"] == "mapping_jump"]
        self.assertEqual(len(jumps), 1)
        self.assertAlmostEqual(jumps[0]["at_out"], 2.0)
        self.assertAlmostEqual(jumps[0]["left_src"], 1.0)
        self.assertAlmostEqual(jumps[0]["right_src"], 5.0)
        self.assertAlmostEqual(jumps[0]["delta_src"], 4.0)

    def test_ease_and_degenerate_span(self):
        d = plan_dict()
        d["segments"] = [
            {"id": "e", "kind": "ease", "start": 0.0, "end": 1.0,
             "source_start": 0.0, "source_end": 1.0, "easing": "smoothstep"},
            {"id": "zero", "kind": "ease", "start": 1.0, "end": 2.0,
             "source_start": 5.0, "source_end": 5.0, "easing": "linear"},
        ]
        p = load_plan(d)
        self.assertAlmostEqual(p.evaluate(0.5).src_time, 0.5)  # smoothstep(.5)=.5
        self.assertGreater(p.evaluate(0.25).src_time, 0.25 ** 2)  # 慢入
        diag = analyze_curve(p)
        codes = {x["code"] for x in diag["degenerate_segments"]}
        self.assertIn("zero_source_span", codes)

    def test_keyframes_revisit_and_reverse_within_segment(self):
        d = plan_dict()
        d["segments"] = [{
            "id": "k", "kind": "keyframes", "start": 0.0, "end": 4.0,
            "keyframes": [
                {"t": 0.0, "src": 0.0},
                {"t": 1.0, "src": 2.0},
                {"t": 2.0, "src": 0.0},   # 倒回同一位置
                {"t": 3.0, "src": 2.0},   # 再次经过
                {"t": 4.0, "src": 1.0},
            ],
        }]
        p = load_plan(d)
        self.assertAlmostEqual(p.evaluate(0.5).src_time, 1.0)
        self.assertAlmostEqual(p.evaluate(1.5).src_time, 1.0)  # 2 -> 0 中点
        self.assertAlmostEqual(p.evaluate(2.5).src_time, 1.0)  # 0 -> 2 中点
        # t=1.0 与 t=3.0 都映射 src=2.0 (同位置多次经过)
        self.assertAlmostEqual(p.evaluate(1.0).src_time, p.evaluate(3.0).src_time)
        diag = analyze_curve(p)
        self.assertTrue(diag["direction_changes"])

    def test_overlap_rejected(self):
        d = plan_dict()
        d["segments"].append({"id": "x", "kind": "rate", "start": 0.5, "end": 1.2,
                              "source_at_start": 0, "rate": 1})
        with self.assertRaises(PlanError):
            load_plan(d)

    def test_bad_easing_rejected(self):
        d = plan_dict()
        d["segments"][0]["kind"] = "ease"
        d["segments"][0]["source_start"] = 0
        d["segments"][0]["source_end"] = 1
        d["segments"][0]["easing"] = "bogus"
        with self.assertRaises(PlanError):
            load_plan(d)

    def test_times_csv(self):
        samples = parse_times_csv("0, 0.25 ,1.5")
        self.assertEqual([s.t for s in samples], [0.0, 0.25, 1.5])


if __name__ == "__main__":
    unittest.main()
