"""时间规格解析与公开取整规则的测试。"""

import unittest
from decimal import Decimal

from wavcut.timefmt import TimeSpecError, parse_time_spec, seconds_to_samples


class TestTimeSpec(unittest.TestCase):
    def test_bare_integer_is_samples(self):
        self.assertEqual(parse_time_spec(44100, 44100), 44100)
        self.assertEqual(parse_time_spec("1234", 8000), 1234)
        self.assertEqual(parse_time_spec("  0  ", 8000), 0)

    def test_sample_suffix(self):
        self.assertEqual(parse_time_spec("1234smp", 44100), 1234)
        self.assertEqual(parse_time_spec("2 frames", 44100), 2)
        self.assertEqual(parse_time_spec("100SAMPLES", 44100), 100)

    def test_decimal_seconds_basic(self):
        self.assertEqual(parse_time_spec("1.0s", 44100), 44100)
        self.assertEqual(parse_time_spec("0.5s", 44100), 22050)
        # 裸小数按秒
        self.assertEqual(parse_time_spec("0.25", 8000), 2000)
        # JSON 浮点按秒
        self.assertEqual(parse_time_spec(1.0, 8000), 8000)

    def test_round_half_up_tie(self):
        # 0.0001875 s * 8000 = 1.5 采样 -> 四舍五入到 2（不是 banker's rounding）
        self.assertEqual(seconds_to_samples(Decimal("0.0001875"), 8000), 2)
        self.assertEqual(parse_time_spec("0.0001875", 8000), 2)
        # 2.5 同样向上
        self.assertEqual(parse_time_spec("0.0003125", 8000), 3)

    def test_decimal_exactness_no_float_drift(self):
        # 0.1s @44100 = 4410 整；用 Decimal 路径不应出现 4409/4411
        self.assertEqual(parse_time_spec("0.1s", 44100), 4410)
        self.assertEqual(parse_time_spec("0.01s", 44100), 441)

    def test_negative_rejected(self):
        with self.assertRaises(TimeSpecError):
            parse_time_spec("-1", 8000)
        with self.assertRaises(TimeSpecError):
            parse_time_spec("-0.5s", 8000)

    def test_invalid_specs(self):
        for bad in ("", "   ", "abc", "1.2.3s", "10ks", "1.5smp", True, None):
            with self.assertRaises(TimeSpecError, msg=f"应拒绝 {bad!r}"):
                parse_time_spec(bad, 8000)

    def test_unknown_unit_message(self):
        with self.assertRaisesRegex(TimeSpecError, "未知单位"):
            parse_time_spec("5xyz", 8000)


if __name__ == "__main__":
    unittest.main()
