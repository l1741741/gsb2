import sys as _sys
from pathlib import Path as _Path
_sys.path.insert(0, str(_Path(__file__).resolve().parent.parent))

import unittest

from chaptertool.timeparse import parse_time, format_clock, to_microseconds


class TestParseTime(unittest.TestCase):
    def test_plain_seconds(self):
        self.assertAlmostEqual(parse_time("12.5"), 12.5)
        self.assertAlmostEqual(parse_time(3), 3.0)
        self.assertAlmostEqual(parse_time(0.25), 0.25)
        self.assertAlmostEqual(parse_time("90s"), 90.0)

    def test_clock_formats(self):
        self.assertAlmostEqual(parse_time("01:02"), 62.0)
        self.assertAlmostEqual(parse_time("1:02:03.5"), 3723.5)
        self.assertAlmostEqual(parse_time("00:00:00.001"), 0.001)
        self.assertAlmostEqual(parse_time("12:34,5"), 754.5)  # 逗号小数

    def test_invalid(self):
        for bad in ("", None, "not-a-time", "-1", "12:60"):
            with self.assertRaises(ValueError):
                parse_time(bad, field="t")

    def test_format_and_us(self):
        self.assertEqual(format_clock(0.0), "00:00:00.000")
        self.assertEqual(format_clock(3723.5), "01:02:03.500")
        self.assertEqual(to_microseconds(0.008333), 8333)


if __name__ == "__main__":
    unittest.main()
