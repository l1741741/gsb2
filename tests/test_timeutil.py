"""时间解析与全局网格舍入的单元测试。"""

import unittest
from fractions import Fraction

from replaymerge.timeutil import (
    TimeParseError,
    grid_index,
    parse_time,
    round_half_up,
)


class TestParseTime(unittest.TestCase):
    def test_plain_seconds_and_numbers(self):
        self.assertEqual(parse_time(3), Fraction(3, 1))
        self.assertEqual(parse_time(0.5), Fraction(1, 2))
        self.assertEqual(parse_time("1.5"), Fraction(3, 2))
        self.assertEqual(parse_time("4"), Fraction(4, 1))
        self.assertEqual(parse_time("0.1"), Fraction(1, 10))

    def test_milliseconds(self):
        self.assertEqual(parse_time("1500ms"), Fraction(3, 2))
        self.assertEqual(parse_time("250 ms"), Fraction(1, 4))
        self.assertEqual(parse_time("1ms"), Fraction(1, 1000))
        self.assertEqual(parse_time("8500MS"), Fraction(17, 2))

    def test_exact_fraction(self):
        self.assertEqual(parse_time("1/30"), Fraction(1, 30))
        self.assertEqual(parse_time("17/2"), Fraction(17, 2))
        # 关键: 1/3 不能被 float 污染
        self.assertEqual(parse_time("1/3"), Fraction(1, 3))

    def test_seconds_suffix_and_clock(self):
        self.assertEqual(parse_time("4s"), Fraction(4, 1))
        self.assertEqual(parse_time("00:00:01.500"), Fraction(3, 2))
        self.assertEqual(parse_time("1:02.5"), Fraction(125, 2))  # 62.5s

    def test_bad_values(self):
        for bad in ("", "not-a-time", "00:60:00", True, object()):
            with self.assertRaises(TimeParseError):
                parse_time(bad)


class TestGrid(unittest.TestCase):
    def test_round_half_up(self):
        self.assertEqual(round_half_up(Fraction(17, 2)), 9)   # 8.5 向上取整
        self.assertEqual(round_half_up(Fraction(85, 10)), 9)
        self.assertEqual(round_half_up(Fraction(84, 10)), 8)
        self.assertEqual(round_half_up(Fraction(0)), 0)

    def test_demo_timeline_grid_counts(self):
        fps = Fraction(30)
        sr = 48000
        # 案例设计边界 (秒): 0,4,7,8.5,12
        bounds = [Fraction(0), Fraction(4), Fraction(7), Fraction(17, 2), Fraction(12)]
        v_idx = [grid_index(t, fps) for t in bounds]
        a_idx = [grid_index(t, Fraction(sr)) for t in bounds]
        self.assertEqual(v_idx, [0, 120, 210, 255, 360])
        self.assertEqual(a_idx, [0, 192000, 336000, 408000, 576000])
        # 分项差 (即各 item 的 n_video/n_audio) 与计划期望一致
        self.assertEqual([v_idx[i + 1] - v_idx[i] for i in range(4)],
                         [120, 90, 45, 105])
        self.assertEqual([a_idx[i + 1] - a_idx[i] for i in range(4)],
                         [192000, 144000, 72000, 168000])

    def test_sum_of_item_counts_telescopes(self):
        # 任意有理数时长: 各边界用同一规则吸附后, 分项之和 == 总量网格序号
        for d in [Fraction(1, 3), Fraction(1, 7), Fraction(1234567, 1000000),
                  Fraction(2997, 100), Fraction(0.0001)]:
            boundaries = [Fraction(0), d / 3, 2 * d / 3, d]
            fps = Fraction(30000, 1001)
            counts = [grid_index(boundaries[i + 1] - boundaries[i], fps)
                      for i in range(3)]
            # 注意: 分项用“区间时长”独立取整会有误差; 计划实际用共享边界差分,
            # 这里验证共享边界差分才闭合。
            starts = [grid_index(b, fps) for b in boundaries]
            shared = [starts[i + 1] - starts[i] for i in range(3)]
            self.assertEqual(sum(shared), grid_index(d, fps))
            self.assertGreaterEqual(min(shared), 0)


if __name__ == "__main__":
    unittest.main()
