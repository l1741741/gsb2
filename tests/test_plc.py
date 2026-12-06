"""plc 包的单元/集成测试，纯标准库：python -m unittest -v"""

from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from plc.audition import extract_segment, render_sample_table, segment_stats
from plc.losses import (
    LossTableError,
    gap_mask,
    merge_gaps,
    parse_loss_table,
)
from plc.report import build_report_dict, render_text_report
from plc.strategies import (
    STRATEGY_HEAD_RAMP,
    STRATEGY_LONG_DECAY,
    STRATEGY_SHORT_INTERP,
    STRATEGY_TAIL_RAMP,
    conceal,
    max_step,
    ms_to_samples,
    verify_preservation,
)
from plc.synth import periodic_signal, pulse_signal, speech_like_signal
from plc.wavio import WavFormatError, read_wav, write_wav


class WavIOTests(unittest.TestCase):
    def test_roundtrip_16k_48k(self):
        for rate in (16000, 48000):
            samples = [0, 1, -1, 32767, -32768, 12345, -12345]
            with tempfile.TemporaryDirectory() as tmp:
                path = os.path.join(tmp, "x.wav")
                write_wav(path, samples, rate)
                loaded = read_wav(path)
                self.assertEqual(loaded.frame_rate, rate)
                self.assertEqual(loaded.samples, samples)

    def test_rejects_other_rate(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "x.wav")
            with self.assertRaises(WavFormatError):
                write_wav(path, [1, 2, 3], 8000)

    def test_rejects_extreme_sample(self):
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(ValueError):
                write_wav(os.path.join(tmp, "x.wav"), [32768], 16000)


class LossTableTests(unittest.TestCase):
    N = 1000

    def test_text_parse_with_comments_and_blanks(self):
        text = "# 注释\n\n10 5   # 行内注释\n  20 3\n"
        items = parse_loss_table(text, self.N)
        self.assertEqual([(i.start, i.length) for i in items], [(10, 5), (20, 3)])

    def test_json_parse_shapes(self):
        arr = [[1, 2], {"start": 10, "length": 4}]
        items = parse_loss_table(json.dumps(arr), self.N)
        self.assertEqual([(i.start, i.length) for i in items], [(1, 2), (10, 4)])

    def test_tail_touching_end_is_valid(self):
        items = parse_loss_table("990 10\n", self.N)
        self.assertEqual(items[0].end, 1000)

    def test_invalid_items_diagnosed_by_index(self):
        cases = [
            ("-1 5\n", "第 0 项"),
            ("10 0\n", "第 0 项"),
            ("999 2\n", "第 0 项"),
            ("1000 1\n", "第 0 项"),
            ("10 -3\n", "第 0 项"),
        ]
        for text, marker in cases:
            with self.subTest(text=text):
                with self.assertRaises(LossTableError) as ctx:
                    parse_loss_table(text, self.N)
                self.assertIn(marker, str(ctx.exception))

    def test_multiple_errors_all_reported(self):
        with self.assertRaises(LossTableError) as ctx:
            parse_loss_table("-1 2\n10 0\n20 5\n", self.N)
        message = str(ctx.exception)
        self.assertIn("第 0 项", message)
        self.assertIn("第 1 项", message)
        self.assertNotIn("第 2 项", message)

    def test_bool_rejected(self):
        with self.assertRaises(LossTableError):
            parse_loss_table(json.dumps([[True, 5]]), self.N)

    def test_merge_adjacent_and_overlapping(self):
        text = "10 5\n15 5\n40 10\n42 3\n80 4\n"
        items = parse_loss_table(text, self.N)
        gaps = merge_gaps(items)
        self.assertEqual([(g.start, g.end) for g in gaps], [(10, 20), (40, 50), (80, 84)])
        self.assertEqual(gaps[0].source_items, (0, 1))
        self.assertEqual(gaps[1].source_items, (2, 3))
        self.assertEqual(gaps[2].source_items, (4,))

    def test_merge_input_order_preserved(self):
        # 输入顺序与位置顺序相反，来源下标仍按输入表顺序报告
        items = parse_loss_table("20 5\n10 10\n", self.N)
        gaps = merge_gaps(items)
        self.assertEqual(len(gaps), 1)
        self.assertEqual(gaps[0].source_items, (0, 1))

    def test_gap_mask(self):
        gaps = merge_gaps(parse_loss_table("2 3\n", 10))
        mask = gap_mask(10, gaps)
        self.assertEqual(bytes(mask), b"\x00\x00\x01\x01\x01" + b"\x00" * 5)


class StrategyTests(unittest.TestCase):
    def setUp(self):
        # 带明显趋势的信号，方便核对插值与衰减
        self.source = [100 * i for i in range(100)]

    def _run(self, text, transition_ms=1.0, rate=16000,
             short_gap_ms=10.0, decay_ms=40.0):
        items = parse_loss_table(text, len(self.source))
        gaps = merge_gaps(items)
        return conceal(self.source, rate, gaps, items=items,
                       transition_ms=transition_ms,
                       short_gap_ms=short_gap_ms, decay_ms=decay_ms)

    def test_lengths_identical(self):
        result = self._run("10 5\n90 5\n")
        self.assertEqual(len(result.silence_samples), len(self.source))
        self.assertEqual(len(result.continuity_samples), len(self.source))

    def test_silence_version_zeroes_gap(self):
        result = self._run("10 5\n", transition_ms=0.0)
        self.assertEqual(result.silence_samples[10:15], [0] * 5)

    def test_short_gap_linear_interpolation_exact(self):
        # 1ms@16k = 16 样本过渡阈值，缺口 5 样本 -> 短缺口
        result = self._run("10 5\n", transition_ms=0.0)
        gap = result.gaps[0]
        self.assertEqual(gap.strategy, STRATEGY_SHORT_INTERP)
        # 左 900，右 1500，插值点 1000..1400
        self.assertEqual(result.continuity_samples[10:15],
                         [1000, 1100, 1200, 1300, 1400])
        self.assertEqual(gap.continuity_metrics.edge_delta_left, 100)
        self.assertEqual(gap.continuity_metrics.edge_delta_right, 100)

    def test_long_gap_decays_to_silence(self):
        # 20 样本缺口：短阈值压到 0.05ms(<1样本)，衰减 2ms=32 样本，
        # 实际斜坡被夹到缺口一半 d//2 = 10，两斜坡之间留出静音段
        items = parse_loss_table("10 20\n", len(self.source))
        gaps = merge_gaps(items)
        result = conceal(self.source, 16000, gaps, items=items,
                         transition_ms=0.0, short_gap_ms=0.05, decay_ms=2.0)
        gap = result.gaps[0]
        self.assertEqual(gap.strategy, STRATEGY_LONG_DECAY)
        interior = result.continuity_samples[10:30]
        # 中段必须出现静音
        self.assertIn(0, interior)
        # 两端连续：边界差为 0（斜坡首值等于邻域样本）
        self.assertEqual(gap.continuity_metrics.edge_delta_left, 0)
        self.assertEqual(gap.continuity_metrics.edge_delta_right, 0)
        # 全程不超过两侧有效样本幅度
        self.assertTrue(all(abs(x) <= 3000 for x in interior))

    def test_head_gap_uses_only_right_material(self):
        result = self._run("0 8\n", transition_ms=0.0)
        gap = result.gaps[0]
        self.assertEqual(gap.strategy, STRATEGY_HEAD_RAMP)
        self.assertIsNone(gap.left_neighbor)
        # 首样本必须为 0：没有任何可引用的历史
        self.assertEqual(result.continuity_samples[0], 0)
        # 斜坡接入右侧首个有效样本 800
        self.assertEqual(result.continuity_samples[7], 700)
        self.assertEqual(result.continuity_samples[8], 800)
        self.assertIsNone(gap.continuity_metrics.edge_delta_left)
        self.assertEqual(gap.continuity_metrics.edge_delta_right, 100)

    def test_tail_gap_decays_to_silence(self):
        result = self._run("95 5\n", transition_ms=0.0)
        gap = result.gaps[0]
        self.assertEqual(gap.strategy, STRATEGY_TAIL_RAMP)
        self.assertIsNone(gap.right_neighbor)
        # 末样本严格衰减到 0
        self.assertEqual(result.continuity_samples[-1], 0)
        self.assertEqual(result.continuity_samples[95], 9400 * 4 / 5)
        self.assertIsNone(gap.continuity_metrics.edge_delta_right)
        # 斜坡首点相对左侧有效样本 9400 的差
        self.assertEqual(gap.continuity_metrics.edge_delta_left, 1880.0)

    def test_all_silent_file(self):
        items = parse_loss_table("0 100\n", 100)
        gaps = merge_gaps(items)
        result = conceal(self.source, 16000, gaps, items=items)
        self.assertEqual(result.silence_samples, [0] * 100)
        self.assertEqual(result.continuity_samples, [0] * 100)

    def test_transition_modifies_neighbor_samples_and_reports_range(self):
        result = self._run("20 4\n", transition_ms=1.0)  # 16 样本/侧
        gap = result.gaps[0]
        self.assertEqual(gap.transition_left, 16)
        self.assertEqual(gap.transition_right, 16)
        self.assertEqual((gap.modified_start, gap.modified_end), (4, 40))
        # 改动区间外逐个保持
        pres = verify_preservation(self.source, result.continuity_samples,
                                   result.modified_ranges)
        self.assertEqual(pres["unexpected_changes"], 0)
        self.assertTrue(pres["length_equal"])
        pres_s = verify_preservation(self.source, result.silence_samples,
                                     result.modified_ranges)
        self.assertEqual(pres_s["unexpected_changes"], 0)

    def test_zero_transition_keeps_all_valid_samples_bitwise(self):
        result = self._run("20 4\n", transition_ms=0.0)
        for i in range(100):
            if 20 <= i < 24:
                continue
            self.assertEqual(result.silence_samples[i], self.source[i], i)
            self.assertEqual(result.continuity_samples[i], self.source[i], i)

    def test_shared_valid_run_split_no_overlap(self):
        # 两缺口只隔 2 个有效样本，过渡请求 16
        result = self._run("20 4\n26 4\n", transition_ms=1.0)
        ranges = result.modified_ranges
        self.assertEqual(ranges[0][1], ranges[1][0])  # 紧邻不重叠
        g1, g2 = result.gaps
        shared = g1.transition_right + g2.transition_left
        self.assertEqual(shared, 2)
        self.assertEqual(g1.transition_right, 1)
        self.assertEqual(g2.transition_left, 1)

    def test_shared_valid_run_odd_split(self):
        # 只隔 3 个有效样本：r//2=1 归左缺口，其余 2 归右缺口
        result = self._run("20 4\n27 4\n", transition_ms=1.0)
        g1, g2 = result.gaps
        self.assertEqual((g1.transition_right, g2.transition_left), (1, 2))
        self.assertEqual(result.modified_ranges[0][1],
                         result.modified_ranges[1][0])

    def test_transition_smooths_edge_jump(self):
        # 无过渡时静音版边界跳变等于邻域样本幅度；加过渡后明显下降
        raw = self._run("20 10\n", transition_ms=0.0)
        smooth = self._run("20 10\n", transition_ms=2.0)
        raw_jump = raw.gaps[0].silence_metrics.edge_delta_left
        smooth_window = smooth.gaps[0].silence_metrics.window_max_left
        self.assertLess(smooth_window, raw_jump)

    def test_ms_conversion(self):
        self.assertEqual(ms_to_samples(16000, 1.0), 16)
        self.assertEqual(ms_to_samples(48000, 1.0), 48)
        with self.assertRaises(ValueError):
            ms_to_samples(16000, -1.0)

    def test_quantize_rounds_away_from_zero_and_clamps(self):
        from plc.strategies import quantize
        self.assertEqual(quantize(0.5), 1)
        self.assertEqual(quantize(-0.5), -1)
        self.assertEqual(quantize(0.4), 0)
        self.assertEqual(quantize(-0.4), 0)
        self.assertEqual(quantize(40000.0), 32767)
        self.assertEqual(quantize(-40000.0), -32768)


class ClickAnalysisTests(unittest.TestCase):
    def test_pulse_signal_contains_impulse(self):
        samples = pulse_signal(16000)
        self.assertGreater(max(abs(x) for x in samples), 25000)
        # 脉冲处的单步跳变远大于普通周期音
        self.assertGreater(max_step(samples), 20000)

    def test_no_concealment_creates_step_larger_than_source(self):
        rate = 16000
        source = pulse_signal(rate)
        items = parse_loss_table(
            "0 200\n5000 80\n9000 2000\n30000 5\n38000 5\n38013 5\n",
            len(source),
        )
        gaps = merge_gaps(items)
        result = conceal(source, rate, gaps, items=items, transition_ms=2.0)
        # 补齐后最大跳变不得超过原始信号自身的最大跳变（无新增“很响短声”）
        self.assertLessEqual(max_step(result.continuity_samples),
                             max_step(source))
        self.assertLessEqual(max_step(result.silence_samples),
                             max_step(source))


class AuditionTests(unittest.TestCase):
    def test_segment_matches_full_output_position(self):
        source = list(range(100))
        items = parse_loss_table("10 5\n", 100)
        gaps = merge_gaps(items)
        result = conceal(source, 16000, gaps, items=items, transition_ms=0.0)
        seg = extract_segment(source, result.silence_samples,
                              result.continuity_samples, 8, 20)
        self.assertEqual(seg.original, source[8:20])
        self.assertEqual(seg.silence, result.silence_samples[8:20])
        self.assertEqual(seg.continuity, result.continuity_samples[8:20])

    def test_segment_head_and_tail_gaps(self):
        source = list(range(100))
        items = parse_loss_table("0 5\n95 5\n", 100)
        gaps = merge_gaps(items)
        result = conceal(source, 16000, gaps, items=items)
        head = extract_segment(source, result.silence_samples,
                               result.continuity_samples, 0, 8)
        self.assertEqual(len(head), 8)
        tail = extract_segment(source, result.silence_samples,
                               result.continuity_samples, 92, 100)
        self.assertEqual(len(tail), 8)
        # 仍有明确结果
        self.assertEqual(head.continuity[0], 0)
        self.assertEqual(tail.continuity[-1], 0)

    def test_segment_out_of_range_clamps(self):
        source = list(range(100))
        result = conceal(source, 16000, [], items=[])
        seg = extract_segment(source, result.silence_samples,
                              result.continuity_samples, -10, 500)
        self.assertEqual((seg.start, seg.end), (0, 100))
        self.assertTrue(seg.warnings)

    def test_sample_table_renders(self):
        source = list(range(10, 30))
        result = conceal(source, 16000, merge_gaps(
            parse_loss_table("5 3\n", 20)),
            items=parse_loss_table("5 3\n", 20))
        seg = extract_segment(source, result.silence_samples,
                              result.continuity_samples, 0, 20)
        text = render_sample_table(seg, [(5, 8)])
        self.assertIn("缺口", text)
        self.assertIn("有效", text)
        stats = segment_stats(seg)
        self.assertEqual(stats["length"], 20)


class SynthDeterminismTests(unittest.TestCase):
    def test_deterministic_and_rates(self):
        for factory in (pulse_signal, periodic_signal, speech_like_signal):
            a = factory(16000)
            b = factory(16000)
            self.assertEqual(a, b)
            self.assertEqual(len(a), 16000 * 2.4)
        self.assertEqual(len(speech_like_signal(48000)), 48000 * 2.4)

    def test_speech_has_pauses_and_dynamics(self):
        samples = speech_like_signal(16000)
        # 存在停顿（连续静音段）
        zero_runs = []
        run = 0
        for x in samples:
            if x == 0:
                run += 1
            else:
                if run:
                    zero_runs.append(run)
                run = 0
        self.assertTrue(any(r >= 100 for r in zero_runs))
        # 强弱变化：音节峰值不全部相同
        peaks = [max(abs(x) for x in samples[i:i + 4000])
                 for i in range(0, len(samples), 4000)]
        self.assertGreater(len(set(peaks)), 1)


class ReportTests(unittest.TestCase):
    def test_report_contains_merge_and_strategy_and_metrics(self):
        source = [100 * i for i in range(200)]
        text = "0 8\n50 5\n55 5\n100 60\n195 5\n"
        items = parse_loss_table(text, len(source))
        gaps = merge_gaps(items)
        result = conceal(source, 16000, gaps, items=items)
        report = build_report_dict(result, source, "losses.txt", "x.wav")
        self.assertEqual(len(report["gaps"]), 4)
        strategies = {g["index"]: g["strategy"] for g in report["gaps"]}
        self.assertEqual(strategies[0], STRATEGY_HEAD_RAMP)
        self.assertEqual(strategies[3], STRATEGY_TAIL_RAMP)
        merged = report["gaps"][1]
        self.assertEqual(merged["source_items"], [1, 2])
        self.assertEqual(merged["input_ranges"],
                         [{"start": 50, "end": 55}, {"start": 55, "end": 60}])
        text_report = render_text_report(report)
        self.assertIn("合并前输入项", text_report)
        self.assertIn("实际改动区间", text_report)
        self.assertIn("边缘跳变", text_report)
        # JSON 可序列化
        json.dumps(report, ensure_ascii=False)


class EndToEndCliTests(unittest.TestCase):
    def test_demo_loss_table_requirements(self):
        from plc.__main__ import demo_loss_table

        for rate, n in ((16000, int(16000 * 2.4)),
                        (48000, int(48000 * 2.4))):
            table = demo_loss_table(rate)
            starts = [s for s, _ in table]
            self.assertEqual(starts[0], 0)  # 从首样本开始丢包
            # 至少两段相邻/重叠
            adjacency = sum(
                1 for (s1, l1), (s2, _) in zip(table, table[1:])
                if s2 <= s1 + l1
            )
            self.assertGreaterEqual(adjacency, 2)
            # 末尾刚好碰到文件长度
            self.assertEqual(table[-1][0] + table[-1][1], n)
            # 成对缺口只隔 2 个有效样本
            self.assertEqual(table[6][0], table[5][0] + table[5][1] + 2)


if __name__ == "__main__":
    unittest.main(verbosity=2)
